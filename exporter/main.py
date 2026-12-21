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
    MS_TENANT_ID, MS_CLIENT_ID
                    optional: upload bigger archives to your Microsoft 365
                    OneDrive and DM a link (see README). Sign in once with
                    "python main.py onedrive-login".
    ONEDRIVE_FOLDER folder in OneDrive for the archives (default: Discord archives)
    ONEDRIVE_LINK_HOURS  links stop working after this many hours (default: 24)

    python main.py onedrive-login            sign in to OneDrive once
    python main.py upload <file.zip>         upload an existing archive, print its link
"""

import argparse
import asyncio
import logging
import os
import sys
from pathlib import Path

import datetime as dt
import json
import zipfile
from typing import Optional

import discord
from discord.http import Route

from archiver import EXPORTABLE, Exporter, Stats, safe_name
from onedrive import NotSignedIn, OneDrive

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


def onedrive() -> Optional[OneDrive]:
    tenant = os.environ.get("MS_TENANT_ID", "").strip()
    client = os.environ.get("MS_CLIENT_ID", "").strip()
    if not (tenant and client):
        return None
    folder = os.environ.get("ONEDRIVE_FOLDER", "").strip() or "Discord archives"
    return OneDrive(tenant, client, HERE / ".onedrive_token.json", folder)


def link_hours() -> float:
    return float(os.environ.get("ONEDRIVE_LINK_HOURS", "24") or 24)


def drive_name(channel: discord.abc.GuildChannel) -> str:
    """One file per channel on OneDrive, so a channel's archive can be found again."""
    return f"{safe_name(channel.name, 'channel')}_{channel.id}.zip"


def drive_name_of_zip(path: Path) -> Optional[str]:
    """The OneDrive name for an existing archive, read from its manifest."""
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
            log.info("Uploading %s to OneDrive: %d%% of %s", name, pct, human_size(total))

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
            bool, "Сделать архив заново, даже если он уже есть на OneDrive", name="заново", default=False,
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

        # An archive of this channel is already on OneDrive: send a new link to it.
        if drive and not refresh:
            try:
                item = await drive.find(name)
            except Exception:
                log.exception("OneDrive lookup of %s failed", name)
                item = None
            if item:
                url = await drive.share_link(item["id"], hours)
                made = dt.datetime.fromisoformat(item["lastModifiedDateTime"].replace("Z", "+00:00")).astimezone()
                log.info("Reusing %s from OneDrive: %s", name, url)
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
                log.info("Discord refused %s as too large, trying OneDrive", zip_path.name)

        if drive:
            try:
                url = await drive.upload_and_share(zip_path, hours, upload_logger(zip_path.name), name=name)
                log.info("Uploaded %s as %s: %s", zip_path.name, name, url)
                await dm.send(f"Архив «{channel.name}», {human_size(size)}, ссылка на скачивание действительна в течении {hours:g} часов. \n{url}")
                return
            except Exception:
                log.exception("OneDrive upload of %s failed", zip_path.name)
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


def run_onedrive_login() -> int:
    drive = onedrive()
    if not drive:
        print("Set MS_TENANT_ID and MS_CLIENT_ID in exporter/.env first (see README).", file=sys.stderr)
        return 2
    print(f"Signed in as {drive.login()}. The bot can now upload to OneDrive.")
    return 0


def run_upload(path: Path) -> int:
    drive = onedrive()
    if not drive:
        print("Set MS_TENANT_ID and MS_CLIENT_ID in exporter/.env first (see README).", file=sys.stderr)
        return 2
    if not path.is_file():
        print(f"No such file: {path}", file=sys.stderr)
        return 2
    try:
        name = drive_name_of_zip(path) or path.name
        print(f"Uploading as {drive.folder}/{name}")
        url = asyncio.run(drive.upload_and_share(path, link_hours(), upload_logger(path.name), name=name))
    except NotSignedIn as e:
        print(e, file=sys.stderr)
        return 2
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
    sub.add_parser("onedrive-login", help="sign in to OneDrive once, so the bot can upload big archives")
    up = sub.add_parser("upload", help="upload an existing archive to OneDrive and print its link")
    up.add_argument("file", type=Path)
    args = parser.parse_args()

    if args.cmd == "onedrive-login":
        return run_onedrive_login()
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
