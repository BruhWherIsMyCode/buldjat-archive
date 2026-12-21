"""Export Discord channels, threads and forums into one self-contained zip.

The zip holds manifest.json, one messages/<channel id>.json per channel or
thread, and a media/ folder with every attachment, avatar, emoji, sticker and
embed image, because Discord's CDN links expire and die with the channel.
FORMAT.md in the repository root describes the layout.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import json
import logging
import os
import re
import shutil
import time
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable, Iterable, Optional
from urllib.parse import urlsplit

import aiohttp
import discord

log = logging.getLogger("archiver")

FORMAT_NAME = "discord-museum-archive"
FORMAT_VERSION = 1

# Embed images and videos come from arbitrary sites; skip anything huge.
MAX_EMBED_MEDIA = 25 * 1024 * 1024
DOWNLOAD_WORKERS = 6
# Download queued files once this many are waiting, so CDN links are used
# while they are still fresh and memory stays flat on long channels.
FLUSH_EVERY = 40

# Overridable so the offline test can point downloads at a local server.
CDN_BASE = "https://cdn.discordapp.com"
MEDIA_BASE = "https://media.discordapp.net"

CUSTOM_EMOJI_RE = re.compile(r"<(a?):([A-Za-z0-9_~]+):(\d+)>")
UNSAFE_CHARS_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')

ExportTarget = discord.abc.GuildChannel
ProgressCallback = Callable[["Stats"], Awaitable[None]]


@dataclass
class Stats:
    channels_total: int = 0
    channels_done: int = 0
    current: str = ""
    messages: int = 0
    files: int = 0
    bytes: int = 0
    failed_downloads: int = 0
    warnings: list[str] = field(default_factory=list)
    started: float = field(default_factory=time.monotonic)

    @property
    def elapsed(self) -> float:
        return time.monotonic() - self.started


def iso(value: Optional[dt.datetime]) -> Optional[str]:
    return value.isoformat() if value else None


def safe_name(name: str, fallback: str = "file", limit: int = 100) -> str:
    name = UNSAFE_CHARS_RE.sub("_", name).strip(" .") or fallback
    if len(name) > limit:
        stem, ext = os.path.splitext(name)
        name = stem[: max(1, limit - len(ext))] + ext
    return name


def strip_query(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}{parts.path}"


def channel_kind(ch: discord.abc.GuildChannel | discord.Thread) -> str:
    if isinstance(ch, discord.Thread):
        return "forum_post" if isinstance(ch.parent, discord.ForumChannel) else "thread"
    if isinstance(ch, discord.MediaChannel):  # subclass of ForumChannel, check first
        return "media"
    if isinstance(ch, discord.ForumChannel):
        return "forum"
    if isinstance(ch, discord.CategoryChannel):
        return "category"
    if isinstance(ch, discord.StageChannel):
        return "stage"
    if isinstance(ch, discord.VoiceChannel):
        return "voice"
    if isinstance(ch, discord.TextChannel):
        return "announcement" if ch.is_news() else "text"
    return "other"


EXPORTABLE = (discord.TextChannel, discord.ForumChannel, discord.VoiceChannel, discord.StageChannel)


class Exporter:
    """One export run. Create it, then `await run()`; it returns the zip path."""

    def __init__(
        self,
        guild: discord.Guild,
        targets: Iterable[ExportTarget],
        out_dir: Path,
        progress: Optional[ProgressCallback] = None,
        keep_folder: bool = False,
    ) -> None:
        self.guild = guild
        self.targets = list(targets)
        self.out_dir = Path(out_dir)
        self.progress = progress
        self.keep_folder = keep_folder

        label = self.targets[0].name if len(self.targets) == 1 else guild.name
        stamp = dt.datetime.now().strftime("%Y-%m-%d_%H-%M")
        self.work = self.out_dir / safe_name(f"{label}_{stamp}", "archive")

        self.stats = Stats()
        self.channels: list[dict] = []
        self.users: dict[str, dict] = {}
        self.failed: list[dict] = []
        self._queue: list[tuple[str, str, Optional[int], tuple[str, ...]]] = []
        self._queued_paths: set[str] = set()
        self._last_report = 0.0
        self._active_threads: list[discord.Thread] = []
        self._private_skipped: list[str] = []
        self.http: aiohttp.ClientSession

    # ------------------------------------------------------------------ run

    async def run(self) -> Path:
        if self.work.exists():
            shutil.rmtree(self.work)
        self.work.mkdir(parents=True)

        timeout = aiohttp.ClientTimeout(total=None, sock_connect=30, sock_read=120)
        async with aiohttp.ClientSession(timeout=timeout) as self.http:
            try:
                self._active_threads = await self.guild.active_threads()
            except discord.HTTPException as e:
                self._warn(f"Не удалось получить список активных веток: {e}")

            channels = self._collect_channels()
            self.stats.channels_total = len(channels)
            await self._report(force=True)

            for ch in channels:
                readable = await self._export_channel(ch)
                if readable and isinstance(ch, (discord.TextChannel, discord.ForumChannel)):
                    threads = await self._threads_of(ch)
                    self.stats.channels_total += len(threads)
                    for thread in threads:
                        await self._export_channel(thread)

            guild_icon = None
            if self.guild.icon:
                guild_icon = self._queue_asset(self.guild.icon.replace(size=256, format="png"), "media/guild")
            await self._flush_downloads()

        if self._private_skipped:
            names = ", ".join(f"#{n}" for n in self._private_skipped)
            self._warn(
                f"Закрытые архивные ветки не сохранены ({names}): боту нужно право «Управлять ветками». "
                "Если таких веток нет, это можно игнорировать."
            )
        self._write_json("manifest.json", self._manifest(guild_icon))
        self._write_readme()
        await self._report(force=True)

        zip_path = await asyncio.to_thread(self._zip)
        if not self.keep_folder:
            await asyncio.to_thread(shutil.rmtree, self.work, True)
        return zip_path

    # ------------------------------------------------------------- channels

    def _collect_channels(self) -> list[ExportTarget]:
        """Expand categories and keep order: categories first, then their channels."""
        result: list[ExportTarget] = []
        seen: set[int] = set()

        def add(ch: ExportTarget) -> None:
            if ch.id in seen:
                return
            seen.add(ch.id)
            result.append(ch)

        for target in self.targets:
            if isinstance(target, discord.CategoryChannel):
                for ch in target.channels:  # already sorted by position
                    if isinstance(ch, EXPORTABLE):
                        add(ch)
            elif isinstance(target, EXPORTABLE):
                add(target)
            else:
                self._warn(f"Канал «{target.name}» этого типа не поддерживается, пропускаю.")
        return result

    async def _threads_of(self, ch: discord.TextChannel | discord.ForumChannel) -> list[discord.Thread]:
        found = {t.id: t for t in self._active_threads if t.parent_id == ch.id}
        try:
            async for t in ch.archived_threads(limit=None):
                found[t.id] = t
        except discord.Forbidden:
            self._warn(f"#{ch.name}: нет доступа к архивным веткам.")
        except discord.HTTPException as e:
            self._warn(f"#{ch.name}: ошибка при получении архивных веток: {e}")

        if isinstance(ch, discord.TextChannel):
            try:
                async for t in ch.archived_threads(private=True, limit=None):
                    found[t.id] = t
            except discord.Forbidden:
                self._private_skipped.append(ch.name)
            except discord.HTTPException as e:
                self._warn(f"#{ch.name}: ошибка при получении приватных веток: {e}")

        return sorted(found.values(), key=lambda t: t.id)

    def _channel_record(self, ch: ExportTarget | discord.Thread) -> dict:
        rec: dict = {
            "id": str(ch.id),
            "type": channel_kind(ch),
            "name": ch.name,
            "created_at": iso(ch.created_at),
            "position": getattr(ch, "position", 0),
        }
        category = getattr(ch, "category", None)
        if category is not None:
            rec["category"] = {"id": str(category.id), "name": category.name, "position": category.position}
        if getattr(ch, "topic", None):
            rec["topic"] = ch.topic
        if getattr(ch, "nsfw", False) or (hasattr(ch, "is_nsfw") and ch.is_nsfw()):
            rec["nsfw"] = True

        if isinstance(ch, discord.ForumChannel):
            rec["tags"] = [
                {"id": str(t.id), "name": t.name, "emoji": self._emoji(t.emoji), "moderated": t.moderated}
                for t in ch.available_tags
            ]
            if ch.default_reaction_emoji:
                rec["default_reaction"] = self._emoji(ch.default_reaction_emoji)

        if isinstance(ch, discord.Thread):
            rec["parent_id"] = str(ch.parent_id)
            rec["created_at"] = iso(ch.created_at or discord.utils.snowflake_time(ch.id))
            rec["owner_id"] = self._user_by_id(ch.owner_id)
            rec["archived"] = ch.archived
            rec["locked"] = ch.locked
            rec["private"] = ch.is_private()
            rec["archive_timestamp"] = iso(ch.archive_timestamp)
            if ch._applied_tags:
                rec["applied_tags"] = [str(t) for t in ch._applied_tags]
        return rec

    async def _export_channel(self, ch: ExportTarget | discord.Thread) -> bool:
        """Export one channel or thread. Returns False if the bot cannot read it."""
        rec = self._channel_record(ch)
        self.channels.append(rec)
        name = ch.name
        self.stats.current = name
        await self._report(force=True)

        if isinstance(ch, discord.ForumChannel):
            # A forum has no messages of its own: its posts are threads.
            self.stats.channels_done += 1
            return ch.permissions_for(self.guild.me).view_channel

        perms = ch.permissions_for(self.guild.me)
        if not (perms.view_channel and perms.read_message_history):
            rec["skipped"] = "Нет доступа"
            self._warn(f"#{name}: у бота нет права читать историю, канал пропущен.")
            self.stats.channels_done += 1
            return False

        messages: list[dict] = []
        readable = True
        try:
            async for m in ch.history(limit=None, oldest_first=True):
                messages.append(self._message(m, ch.id))
                self.stats.messages += 1
                if len(self._queue) >= FLUSH_EVERY:
                    await self._flush_downloads()
                await self._report()
        except discord.Forbidden:
            rec["skipped"] = "Нет доступа"
            self._warn(f"#{name}: Discord отказал в доступе к истории.")
            readable = False
        except discord.HTTPException as e:
            rec["incomplete"] = True
            self._warn(f"#{name}: история сохранена не полностью ({e}).")

        await self._flush_downloads()
        if messages:
            rec["messages_file"] = f"messages/{ch.id}.json"
            self._write_json(rec["messages_file"], messages)
        rec["message_count"] = len(messages)
        rec["pinned_count"] = sum(1 for m in messages if m.get("pinned"))
        self.stats.channels_done += 1
        return readable

    # ------------------------------------------------------------- messages

    def _message(self, m: discord.Message, channel_id: int) -> dict:
        rec: dict = {
            "id": str(m.id),
            "type": m.type.name,
            "author": self._user(m.author),
            "content": m.content,
            "created_at": iso(m.created_at),
        }
        if m.edited_at:
            rec["edited_at"] = iso(m.edited_at)
        if m.pinned:
            rec["pinned"] = True
        if m.type not in (discord.MessageType.default, discord.MessageType.reply):
            rec["type_id"] = m.type.value
            try:
                text = m.system_content
                if text and text != m.content:
                    rec["system_text"] = text
            except Exception:  # py-cord may not know every new type
                pass
        # "<user> used /command" line above bot replies to slash commands
        interaction = getattr(m, "interaction", None)
        meta = getattr(m, "interaction_metadata", None)
        user = getattr(interaction, "user", None) or getattr(meta, "user", None)
        if user is not None:
            rec["interaction"] = {"user": self._user(user), "name": getattr(interaction, "name", None)}
        if m.webhook_id:
            rec["webhook"] = {
                "name": m.author.display_name,
                "avatar": self._queue_asset(m.author.display_avatar.replace(size=128, format="png"), "media/avatars"),
            }

        self._queue_emojis_in(m.content)
        for u in m.mentions:
            self._user(u)

        ref = m.reference
        if ref and ref.message_id:
            ref_rec: dict = {"message_id": str(ref.message_id)}
            if ref.channel_id and ref.channel_id != channel_id:
                ref_rec["channel_id"] = str(ref.channel_id)
            ref_type = getattr(ref, "type", None)
            if ref_type is not None and ref_type.name == "forward":
                ref_rec["forward"] = True
            resolved = ref.resolved
            if isinstance(resolved, discord.Message):
                ref_rec["author"] = self._user(resolved.author)
                ref_rec["content"] = resolved.content[:300]
                if resolved.attachments or resolved.embeds:
                    ref_rec["has_media"] = True
                self._queue_emojis_in(ref_rec["content"])
            elif isinstance(resolved, discord.DeletedReferencedMessage):
                ref_rec["deleted"] = True
            rec["reference"] = ref_rec

        if m.attachments:
            rec["attachments"] = [self._attachment(a, channel_id) for a in m.attachments]
            if m.flags.is_voice_message:
                for a in rec["attachments"]:
                    a["voice"] = True
        if m.embeds:
            rec["embeds"] = [self._embed(e) for e in m.embeds]
        if m.reactions:
            rec["reactions"] = [{"emoji": self._emoji(r.emoji), "count": r.count} for r in m.reactions]
        if m.stickers:
            rec["stickers"] = [self._sticker(s) for s in m.stickers]
        if m.poll:
            rec["poll"] = self._poll(m.poll)

        # Forwarded messages carry a copy ("snapshot") of the original.
        forwarded = [s.message for s in (getattr(m, "snapshots", None) or []) if s.message]
        if forwarded:
            rec["forwarded"] = [
                {
                    "content": f.content,
                    "created_at": iso(f.created_at),
                    "attachments": [self._attachment(a, channel_id) for a in f.attachments],
                    "embeds": [self._embed(e) for e in f.embeds],
                }
                for f in forwarded
            ]
            for f in forwarded:
                self._queue_emojis_in(f.content)
        return rec

    def _attachment(self, a: discord.Attachment, channel_id: int) -> dict:
        path = f"media/attachments/{channel_id}/{a.id}_{safe_name(a.filename)}"
        self._enqueue(a.url, path)
        rec: dict = {
            "id": str(a.id),
            "filename": a.filename,
            "size": a.size,
            "path": path,
            "url": strip_query(a.url),
        }
        for key in ("content_type", "width", "height", "description", "title"):
            value = getattr(a, key, None)
            if value:
                rec[key] = value
        if a.duration_secs:
            rec["duration"] = a.duration_secs
        if a.is_spoiler():
            rec["spoiler"] = True
        return rec

    def _embed(self, e: discord.Embed) -> dict:
        d = e.to_dict()
        local: dict = {}
        for key in ("image", "thumbnail"):
            part = d.get(key) or {}
            if part.get("proxy_url") or part.get("url"):
                local[key] = self._enqueue_external(part.get("proxy_url"), part.get("url"))
        video = d.get("video") or {}
        if video.get("proxy_url"):  # gifv / uploaded video; YouTube has no proxy_url
            local["video"] = self._enqueue_external(video["proxy_url"], video.get("url"))
        for key in ("author", "footer"):
            part = d.get(key) or {}
            if part.get("proxy_icon_url") or part.get("icon_url"):
                local[f"{key}_icon"] = self._enqueue_external(part.get("proxy_icon_url"), part.get("icon_url"))
        local = {k: v for k, v in local.items() if v}
        if local:
            d["_local"] = local
        return d

    def _sticker(self, s: discord.StickerItem) -> dict:
        rec: dict = {"id": str(s.id), "name": s.name, "format": s.format.name}
        if s.format is not discord.StickerFormatType.lottie:
            ext = "gif" if s.format is discord.StickerFormatType.gif else "png"
            rec["path"] = f"media/stickers/{s.id}.{ext}"
            self._enqueue(f"{MEDIA_BASE}/stickers/{s.id}.{ext}?size=320", rec["path"])
        return rec

    def _poll(self, p: discord.Poll) -> dict:
        return {
            "question": p.question.text,
            "multiple": bool(p.allow_multiselect),
            "expires_at": iso(p.expiry),
            "total_votes": p.total_votes(),
            "answers": [{"text": a.text, "votes": a.count, "emoji": self._emoji(a.emoji)} for a in p.answers],
        }

    # ---------------------------------------------------------- users/emoji

    def _user(self, u: discord.User | discord.Member) -> str:
        uid = str(u.id)
        is_member = isinstance(u, discord.Member)
        existing = self.users.get(uid)
        if existing and (existing["_member"] or not is_member):
            return uid
        avatar = u.display_avatar.replace(size=128, format="png")
        rec = {
            "name": u.name,
            "display_name": u.display_name,
            "bot": u.bot,
            "avatar": self._queue_asset(avatar, "media/avatars"),
            "_member": is_member,
        }
        if u.global_name:
            rec["global_name"] = u.global_name
        if is_member and u.color.value:
            rec["color"] = f"#{u.color.value:06x}"
        self.users[uid] = rec
        return uid

    def _user_by_id(self, user_id: Optional[int]) -> Optional[str]:
        if not user_id:
            return None
        member = self.guild.get_member(user_id)
        return self._user(member) if member else str(user_id)

    def _emoji(self, e) -> Optional[dict]:
        if e is None:
            return None
        if isinstance(e, str):
            return {"name": e}
        if not getattr(e, "id", None):
            return {"name": e.name}
        return {
            "id": str(e.id),
            "name": e.name,
            "animated": bool(e.animated),
            "path": self._queue_custom_emoji(e.id, bool(e.animated)),
        }

    def _queue_emojis_in(self, text: str) -> None:
        for animated, _name, emoji_id in CUSTOM_EMOJI_RE.findall(text or ""):
            self._queue_custom_emoji(int(emoji_id), animated == "a")

    def _queue_custom_emoji(self, emoji_id: int, animated: bool) -> str:
        ext = "gif" if animated else "png"
        path = f"media/emojis/{emoji_id}.{ext}"
        self._enqueue(f"{CDN_BASE}/emojis/{emoji_id}.{ext}?size=96", path)
        return path

    # ------------------------------------------------------------ downloads

    def _queue_asset(self, asset: discord.Asset, folder: str) -> str:
        ext = os.path.splitext(urlsplit(asset.url).path)[1] or ".png"
        path = f"{folder}/{safe_name(asset.key)}{ext}"
        self._enqueue(asset.url, path)
        return path

    def _enqueue_external(self, url: Optional[str], original: Optional[str] = None) -> Optional[str]:
        """Queue an embed image. `url` is Discord's proxy copy; `original` is tried if the proxy refuses."""
        urls = [u for u in (url, original) if u and u.startswith(("http://", "https://"))]
        if not urls:
            return None
        url = urls[0]
        clean = strip_query(urls[-1])
        ext = os.path.splitext(urlsplit(clean).path)[1].lower()
        if not re.fullmatch(r"\.[a-z0-9]{1,5}", ext):
            ext = ""
        digest = hashlib.sha1(clean.encode()).hexdigest()[:20]
        path = f"media/embeds/{digest}{ext}"
        self._enqueue(url, path, MAX_EMBED_MEDIA, fallbacks=tuple(urls[1:]))
        return path

    def _enqueue(self, url: str, path: str, max_size: Optional[int] = None, fallbacks: tuple[str, ...] = ()) -> None:
        if path in self._queued_paths:
            return
        self._queued_paths.add(path)
        self._queue.append((url, path, max_size, fallbacks))

    async def _flush_downloads(self) -> None:
        jobs, self._queue = self._queue, []
        if not jobs:
            return
        sem = asyncio.Semaphore(DOWNLOAD_WORKERS)

        async def one(url: str, path: str, max_size: Optional[int], fallbacks: tuple[str, ...]) -> None:
            async with sem:
                error = await self._download(url, self.work / path, max_size)
                for alt in fallbacks:
                    if not error or error == "too large, skipped":
                        break
                    error = await self._download(alt, self.work / path, max_size)
                if error:
                    self.stats.failed_downloads += 1
                    self.failed.append({"path": path, "url": strip_query(url), "error": error})
                    log.warning("download failed: %s (%s)", strip_query(url), error)

        await asyncio.gather(*(one(*job) for job in jobs))
        await self._report()

    async def _download(self, url: str, dest: Path, max_size: Optional[int]) -> Optional[str]:
        error = "unknown error"
        for attempt in range(4):
            try:
                async with self.http.get(url) as r:
                    if r.status == 429:
                        await asyncio.sleep(float(r.headers.get("Retry-After", 5)))
                        error = "HTTP 429"
                        continue
                    if r.status in (403, 404, 410):
                        return f"HTTP {r.status}"
                    if r.status != 200:
                        error = f"HTTP {r.status}"
                        await asyncio.sleep(2 * (attempt + 1))
                        continue
                    if max_size and (r.content_length or 0) > max_size:
                        return "too large, skipped"
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    part = dest.with_name(dest.name + ".part")
                    size = 0
                    with open(part, "wb") as f:
                        async for chunk in r.content.iter_chunked(1 << 16):
                            size += len(chunk)
                            if max_size and size > max_size:
                                break
                            f.write(chunk)
                    if max_size and size > max_size:
                        part.unlink(missing_ok=True)
                        return "too large, skipped"
                    part.replace(dest)
                    self.stats.files += 1
                    self.stats.bytes += size
                    return None
            except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as e:
                error = f"{type(e).__name__}: {e}"
                await asyncio.sleep(2 * (attempt + 1))
        return error

    # --------------------------------------------------------------- output

    def _manifest(self, guild_icon: Optional[str]) -> dict:
        for rec in self.users.values():
            rec.pop("_member", None)
        return {
            "format": FORMAT_NAME,
            "version": FORMAT_VERSION,
            "exported_at": iso(dt.datetime.now(dt.timezone.utc)),
            "guild": {"id": str(self.guild.id), "name": self.guild.name, "icon": guild_icon},
            "targets": [str(t.id) for t in self.targets],
            "channels": self.channels,
            "users": self.users,
            "roles": {
                str(r.id): {"name": r.name, "color": f"#{r.color.value:06x}" if r.color.value else None}
                for r in self.guild.roles
            },
            "channel_names": {str(c.id): c.name for c in self.guild.channels},
            "stats": {
                "channels": len([c for c in self.channels if c["type"] != "category"]),
                "messages": self.stats.messages,
                "files": self.stats.files,
                "bytes": self.stats.bytes,
            },
            "failed_downloads": self.failed,
            "warnings": self.stats.warnings,
        }

    def _write_json(self, rel_path: str, data) -> None:
        path = self.work / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))

    def _write_readme(self) -> None:
        viewer = os.environ.get("VIEWER_URL", "").strip()
        lines = [
            f"Архив Discord: {self.guild.name}",
            f"Создан: {dt.datetime.now().strftime('%d.%m.%Y %H:%M')}",
            "",
            "Чтобы посмотреть архив, откройте сайт-просмотрщик и выберите этот zip-файл целиком.",
            "Распаковывать его не нужно. Файл никуда не загружается, он читается прямо в браузере.",
        ]
        if viewer:
            lines += ["", f"Просмотрщик: {viewer}"]
        (self.work / "README.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")

    def _zip(self) -> Path:
        zip_path = self.work.with_suffix(".zip")
        files = sorted(p for p in self.work.rglob("*") if p.is_file() and not p.name.endswith(".part"))
        # manifest first so a truncated download still shows what it is
        files.sort(key=lambda p: p.name != "manifest.json")
        with zipfile.ZipFile(zip_path, "w", allowZip64=True) as z:
            for p in files:
                arc = p.relative_to(self.work).as_posix()
                # Media is stored uncompressed so the viewer can read it
                # straight out of the zip without unpacking anything.
                method = zipfile.ZIP_DEFLATED if arc.endswith((".json", ".txt")) else zipfile.ZIP_STORED
                z.write(p, arc, compress_type=method)
        return zip_path

    # ------------------------------------------------------------- progress

    def _warn(self, text: str) -> None:
        log.warning(text)
        self.stats.warnings.append(text)

    async def _report(self, force: bool = False) -> None:
        now = time.monotonic()
        if not self.progress or (not force and now - self._last_report < 5):
            return
        self._last_report = now
        try:
            await self.progress(self.stats)
        except Exception:  # progress is cosmetic; never break the export
            log.exception("progress callback failed")
