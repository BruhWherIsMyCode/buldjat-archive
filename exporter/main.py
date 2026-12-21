"""Discord archive bot (py-cord).

    python main.py bot                       run the bot with the /archive command
    python main.py export <id> [<id> ...]    export channels/categories by id and exit

Settings come from environment variables or a .env file next to this script:
    DISCORD_TOKEN   bot token (required)
    ARCHIVE_DIR     where zips are written (default: ../exports)
    GUILD_IDS       optional, comma-separated: register /archive only in these
                    servers, which makes it show up instantly
    ALLOWED_USER_IDS  comma-separated user ids that may run /archive besides
                    members with the Administrator permission (default: none)
    DM_LIMIT_MB     archives up to this size are sent to DMs as a file
                    (default: 9, because Discord limits bot uploads to 10 MB)
    VIEWER_URL      optional, printed into README.txt inside each archive
    MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, SHAREPOINT_SITE
                    optional: upload bigger archives to a SharePoint site as the
                    bot's own app and DM a link (see README)
    ONEDRIVE_FOLDER folder in the site's documents (default: Discord archives)
    ONEDRIVE_LINK_HOURS  links stop working after this many hours (default: 24)

    python main.py sharepoint-grant          one-time: let the app write to the site
    python main.py sharepoint-check          check the SharePoint setup without changing anything
    python main.py upload <file.zip>         upload an existing archive, print its link
"""

import argparse
import asyncio
import logging
import os
import sys
from pathlib import Path

import base64
import datetime as dt
import json
import zipfile
from typing import Optional

import discord
from discord.http import Route

from archiver import EXPORTABLE, Exporter, Stats, safe_name
from onedrive import AppAuth, SiteDrive, admin_token, get_site_id, grant_write

HERE = Path(__file__).resolve().parent
log = logging.getLogger("bot")


def load_env(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def human_size(n: float) -> str:
    for unit in ("Б", "КБ", "МБ", "ГБ"):
        if n < 1024 or unit == "ГБ":
            return f"{n:.0f} {unit}" if unit == "Б" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} ГБ"


def human_time(seconds: float) -> str:
    m, s = divmod(int(seconds), 60)
    h, m = divmod(m, 60)
    return f"{h} ч {m} мин" if h else f"{m} мин {s} с" if m else f"{s} с"


def progress_text(title: str, st: Stats) -> str:
    return (
        f"📦 Архивирую **{title}**\n"
        f"Каналов и веток: {st.channels_done}/{st.channels_total}"
        + (f" · сейчас: {st.current}" if st.current else "")
        + f"\nСообщений: {st.messages:,} · файлов: {st.files:,} ({human_size(st.bytes)})".replace(",", " ")
        + f"\nПрошло: {human_time(st.elapsed)}"
    )


def done_text(title: str, st: Stats, zip_path: Path) -> str:
    lines = [
        f"✅ Архив **{title}** готов за {human_time(st.elapsed)}.",
        f"Сообщений: {st.messages:,} · файлов: {st.files:,}".replace(",", " "),
        f"Файл: `{zip_path.name}` ({human_size(zip_path.stat().st_size)})",
    ]
    if st.failed_downloads:
        lines.append(f"⚠️ Не скачалось файлов: {st.failed_downloads} (список внутри архива).")
    if st.warnings:
        lines.append(f"⚠️ Предупреждений: {len(st.warnings)}")
        lines += [f"• {w}" for w in st.warnings[:5]]
        if len(st.warnings) > 5:
            lines.append(f"…и ещё {len(st.warnings) - 5}, все они записаны в архив.")
    return "\n".join(lines)[:1990]


def make_intents() -> discord.Intents:
    intents = discord.Intents.default()
    intents.message_content = True  # privileged: enable it in the Developer Portal
    return intents


def out_dir() -> Path:
    path = Path(os.environ.get("ARCHIVE_DIR") or HERE.parent / "exports")
    path.mkdir(parents=True, exist_ok=True)
    return path


# --------------------------------------------------------------------- bot


def allowed_user_ids() -> set[int]:
    raw = os.environ.get("ALLOWED_USER_IDS", "")
    return {int(x) for x in raw.replace(" ", "").split(",") if x}


def dm_limit() -> int:
    return int(float(os.environ.get("DM_LIMIT_MB", "9")) * 1024 * 1024)


def ms_settings() -> dict:
    return {k: os.environ.get(k, "").strip() for k in ("MS_TENANT_ID", "MS_CLIENT_ID", "MS_CLIENT_SECRET", "SHAREPOINT_SITE")}


def onedrive() -> Optional[SiteDrive]:
    """The SharePoint site library the bot uploads to, or None if it is not set up."""
    cfg = ms_settings()
    if not all(cfg.values()):
        return None
    folder = os.environ.get("ONEDRIVE_FOLDER", "").strip() or "Discord archives"
    auth = AppAuth(cfg["MS_TENANT_ID"], cfg["MS_CLIENT_ID"], cfg["MS_CLIENT_SECRET"])
    return SiteDrive(auth, cfg["SHAREPOINT_SITE"], folder)


def link_hours() -> float:
    return float(os.environ.get("ONEDRIVE_LINK_HOURS", "24") or 24)


def drive_name(channel: discord.abc.GuildChannel) -> str:
    """One file per channel on SharePoint, so a channel's archive can be found again."""
    return f"{safe_name(channel.name, 'channel')}_{channel.id}.zip"


def drive_name_of_zip(path: Path) -> Optional[str]:
    """The SharePoint name for an existing archive, read from its manifest."""
    try:
        with zipfile.ZipFile(path) as z:
            manifest = json.loads(z.read("manifest.json"))
    except (OSError, KeyError, zipfile.BadZipFile, json.JSONDecodeError):
        return None
    targets = manifest.get("targets") or []
    if len(targets) != 1:
        return None
    name = manifest.get("channel_names", {}).get(targets[0]) or next(
        (c["name"] for c in manifest.get("channels", []) if c["id"] == targets[0]), None)
    return f"{safe_name(name, 'channel')}_{targets[0]}.zip" if name else None


def upload_logger(name: str):
    last = {"pct": -10}

    async def progress(done: int, total: int) -> None:
        pct = done * 100 // total
        if pct >= last["pct"] + 10 or done == total:
            last["pct"] = pct
            log.info("Uploading %s to SharePoint: %d%% of %s", name, pct, human_size(total))

    return progress


def can_read(channel: discord.abc.GuildChannel) -> bool:
    perms = channel.permissions_for(channel.guild.me)
    if isinstance(channel, discord.CategoryChannel):
        return perms.view_channel
    return perms.view_channel and perms.read_message_history


async def dms_open(bot: discord.Bot, user: discord.abc.User) -> bool:
    """Check that the bot may DM this user, without sending anything.

    Discord checks DM permission before it validates the message, so an empty
    message is refused with 50007 when DMs are closed and with 50006 ("cannot
    send an empty message") when they are open. Nothing is delivered either way.
    """
    try:
        dm = user.dm_channel or await user.create_dm()
        await bot.http.request(Route("POST", "/channels/{channel_id}/messages", channel_id=dm.id), json={})
    except discord.Forbidden:
        return False
    except discord.HTTPException as e:
        return e.code == 50006
    return True


def run_bot(token: str) -> None:
    guild_ids = [int(g) for g in os.environ.get("GUILD_IDS", "").replace(" ", "").split(",") if g]
    bot = discord.Bot(intents=make_intents(), debug_guilds=guild_ids or None)
    allowed = allowed_user_ids()
    # One export at a time. asyncio.Lock wakes waiters in the order they arrived,
    # so commands run first come, first served. `queue` holds the channel ids that
    # are waiting or running.
    lock = asyncio.Lock()
    queue: list[int] = []

    @bot.event
    async def on_ready() -> None:
        log.info("Logged in as %s, in %d server(s). Archives go to %s", bot.user, len(bot.guilds), out_dir())

    @bot.slash_command(
        name="archive",
        description="Сохранить канал, форум или категорию в архив",
        contexts={discord.InteractionContextType.guild},
    )
    async def archive(
        ctx: discord.ApplicationContext,
        channel: discord.Option(
            discord.abc.GuildChannel,
            "Канал, форум или категория (все каналы внутри неё)",
            channel_types=[
                discord.ChannelType.category,
                discord.ChannelType.text,
                discord.ChannelType.news,
                discord.ChannelType.forum,
                discord.ChannelType.media,
                discord.ChannelType.voice,
                discord.ChannelType.stage_voice,
            ],
        ),
        refresh: discord.Option(
            bool, "Сделать архив заново, даже если он уже загружен", name="заново", default=False,
        ),
    ) -> None:
        # Only the person who ran the command sees these replies.
        await ctx.defer(ephemeral=True)
        user = ctx.author
        perms = getattr(user, "guild_permissions", None)
        if user.id not in allowed and not (perms and perms.administrator):
            await ctx.edit(content="Нет доступа.")
            return
        # A channel the bot cannot see is missing from its cache: py-cord then hands
        # over a stand-in built from the command data, so look it up ourselves.
        target = ctx.guild.get_channel(channel.id)
        if target is None or not can_read(target):
            await ctx.edit(content="Не вижу канала!")
            return
        if not isinstance(target, (discord.CategoryChannel, *EXPORTABLE)):
            await ctx.edit(content="Этот канал нельзя архивировать.")
            return
        if target.id in queue:
            await ctx.edit(content="Этот канал уже в очереди.")
            return
        if not await dms_open(bot, user):
            await ctx.edit(content="Не могу написать вам в личные сообщения. Разрешите их и запустите команду снова.")
            return

        ahead = len(queue)
        queue.append(target.id)
        if ahead:
            await ctx.edit(content=f"В очереди. Перед этим архивом: {ahead}.")
        else:
            await ctx.delete()
        try:
            async with lock:
                log.info("%s (%s) archives %s (refresh=%s)", user, user.id, target, refresh)
                await deliver(user, target, refresh)
        except Exception as e:
            log.exception("archive of %s failed", target)
            try:
                dm = user.dm_channel or await user.create_dm()
                await dm.send(f"Архив «{target.name}» не создан: {type(e).__name__}: {e}"[:1900])
            except discord.HTTPException:
                pass
        finally:
            queue.remove(target.id)

    async def deliver(user: discord.abc.User, channel: discord.abc.GuildChannel, refresh: bool) -> None:
        dm = user.dm_channel or await user.create_dm()
        drive = onedrive()
        name = drive_name(channel)
        hours = link_hours()

        # An archive of this channel is already on SharePoint: send a new link to it.
        if drive and not refresh:
            try:
                item = await drive.find(name)
            except Exception:
                log.exception("SharePoint lookup of %s failed", name)
                item = None
            if item:
                url = await drive.share_link(item["id"], hours)
                made = dt.datetime.fromisoformat(item["lastModifiedDateTime"].replace("Z", "+00:00")).astimezone()
                log.info("Reusing %s from SharePoint: %s", name, url)
                await dm.send(f"Архив «{channel.name}» от {made:%d.%m.%Y %H:%M}, {human_size(item.get('size', 0))}, "
                              f"ссылка на {hours:g} ч: {url}")
                return

        async def on_progress(st: Stats) -> None:
            log.info(progress_text(channel.name, st).replace("\n", " | ").replace("**", ""))

        zip_path = await Exporter(channel.guild, [channel], out_dir(), progress=on_progress).run()
        size = zip_path.stat().st_size

        if size <= dm_limit():
            try:
                await dm.send(file=discord.File(zip_path))
                log.info("Sent %s (%s) to %s", zip_path.name, human_size(size), user)
                return
            except discord.HTTPException as e:
                if e.status != 413:  # 413: Discord says the file is too big after all
                    raise
                log.info("Discord refused %s as too large, trying SharePoint", zip_path.name)

        if drive:
            try:
                url = await drive.upload_and_share(zip_path, hours, upload_logger(zip_path.name), name=name)
                log.info("Uploaded %s as %s: %s", zip_path.name, name, url)
                await dm.send(f"Архив «{channel.name}», {human_size(size)}, ссылка на скачивание действительна в течении {hours:g} часов. \n{url}")
                return
            except Exception:
                log.exception("SharePoint upload of %s failed", zip_path.name)
        log.info("%s is %s and could not be sent; kept in %s", zip_path.name, human_size(size), zip_path.parent)
        await dm.send(f"Не удалось отправить архив.")

    bot.run(token)


# --------------------------------------------------------------------- cli


def run_export(token: str, ids: list[int], keep_folder: bool) -> int:
    client = discord.Client(intents=make_intents())
    result = {"code": 1}

    async def on_progress(st: Stats) -> None:
        print(progress_text("export", st).replace("**", "").replace("\n", " | "), flush=True)

    @client.event
    async def on_ready() -> None:
        try:
            targets = []
            for cid in ids:
                ch = client.get_channel(cid)
                if ch is None:
                    print(f"Channel {cid} not found (is the bot in that server?)", file=sys.stderr)
                    return
                targets.append(ch)
            guilds = {t.guild.id for t in targets}
            if len(guilds) != 1:
                print("All ids must belong to the same server.", file=sys.stderr)
                return
            exporter = Exporter(targets[0].guild, targets, out_dir(), progress=on_progress, keep_folder=keep_folder)
            zip_path = await exporter.run()
            print(done_text(", ".join(t.name for t in targets), exporter.stats, zip_path).replace("**", ""))
            print(f"\nSaved to: {zip_path}")
            result["code"] = 0
        finally:
            await client.close()

    client.run(token)
    return result["code"]


def run_sharepoint_grant() -> int:
    """One-time: an admin of the site signs in and gives the app write access to it."""
    cfg = ms_settings()
    missing = [k for k in ("MS_TENANT_ID", "MS_CLIENT_ID", "SHAREPOINT_SITE") if not cfg[k]]
    if missing:
        print(f"Set {', '.join(missing)} in exporter/.env first (see README).", file=sys.stderr)
        return 2
    print("Sign in as an admin of the SharePoint site. This login is used once and not saved.")
    token = admin_token(cfg["MS_TENANT_ID"], cfg["MS_CLIENT_ID"], ["Sites.FullControl.All"])

    async def grant() -> None:
        site_id = await get_site_id(token, cfg["SHAREPOINT_SITE"])
        result = await grant_write(token, site_id, cfg["MS_CLIENT_ID"], "Discord Archive Bot")
        print(f"Done: the app can now write to {cfg['SHAREPOINT_SITE']} (roles: {', '.join(result.get('roles', []))}).")

    asyncio.run(grant())
    return 0


def run_sharepoint_check() -> int:
    """Read-only check of the SharePoint setup, step by step."""
    cfg = ms_settings()
    missing = [k for k, v in cfg.items() if not v]
    if missing:
        print(f"Missing in exporter/.env: {', '.join(missing)}", file=sys.stderr)
        return 2
    drive = onedrive()

    async def check() -> int:
        try:
            token = await drive.auth.token()
        except Exception as e:
            print(f"1. App sign-in FAILED: {e}\n   Check MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET (the secret may have expired).")
            return 1
        payload = token.split(".")[1]
        roles = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("roles") or []
        print(f"1. App sign-in OK, permissions: {', '.join(roles) or 'none'}")
        if "Sites.Selected" not in roles:
            print("   The app has no Sites.Selected permission yet. Grant admin consent for it in Entra "
                  "and wait a few minutes.")
            return 1
        try:
            await drive.drive()
        except Exception as e:
            print(f"2. Site FAILED: {e}\n   Check SHAREPOINT_SITE, and that 'python main.py sharepoint-grant' was run "
                  "for this site. A fresh grant can take a few minutes to work.")
            return 1
        print(f"2. Site OK: {cfg['SHAREPOINT_SITE']}")
        try:
            files = await drive.list_folder()
        except Exception as e:
            print(f"3. Folder FAILED: {e}")
            return 1
        if files is None:
            print(f"3. Folder '{drive.folder}' does not exist yet. The bot creates it with the first upload.")
        else:
            print(f"3. Folder '{drive.folder}' OK, {len(files)} file(s):")
            for f in files:
                print(f"   {f['name']}  {human_size(f.get('size', 0))}  {f.get('lastModifiedDateTime', '')[:16].replace('T', ' ')}")
        print("Everything the bot needs works. Creating links also needs 'Anyone' sharing on the site, "
              "which this check cannot test without making a link.")
        return 0

    return asyncio.run(check())


def run_upload(path: Path) -> int:
    drive = onedrive()
    if not drive:
        print("Set MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET and SHAREPOINT_SITE in exporter/.env (see README).",
              file=sys.stderr)
        return 2
    if not path.is_file():
        print(f"No such file: {path}", file=sys.stderr)
        return 2
    name = drive_name_of_zip(path) or path.name
    print(f"Uploading as {drive.folder}/{name}")
    url = asyncio.run(drive.upload_and_share(path, link_hours(), upload_logger(path.name), name=name))
    print(f"\nLink: {url}")
    return 0


def main() -> int:
    # Windows consoles default to a legacy code page that cannot print Cyrillic.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    load_env(HERE / ".env")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    parser = argparse.ArgumentParser(description="Archive Discord channels into a zip for the viewer.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("bot", help="run the bot with the /archive slash command")
    exp = sub.add_parser("export", help="export the given channel or category ids, then exit")
    exp.add_argument("ids", nargs="+", type=int)
    exp.add_argument("--keep-folder", action="store_true", help="keep the unzipped folder too")
    sub.add_parser("sharepoint-grant", help="one-time: let the app write to the SharePoint site")
    sub.add_parser("sharepoint-check", help="check the SharePoint setup without changing anything")
    up = sub.add_parser("upload", help="upload an existing archive to SharePoint and print its link")
    up.add_argument("file", type=Path)
    args = parser.parse_args()

    if args.cmd == "sharepoint-grant":
        return run_sharepoint_grant()
    if args.cmd == "sharepoint-check":
        return run_sharepoint_check()
    if args.cmd == "upload":
        return run_upload(args.file)

    token = os.environ.get("DISCORD_TOKEN", "").strip()
    if not token:
        print("Set DISCORD_TOKEN in exporter/.env (see .env.example).", file=sys.stderr)
        return 2

    if args.cmd == "bot":
        run_bot(token)
        return 0
    return run_export(token, args.ids, args.keep_folder)


if __name__ == "__main__":
    sys.exit(main())
