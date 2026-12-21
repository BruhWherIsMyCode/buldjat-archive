"""Discord archive bot (py-cord).

    python main.py bot                       run the bot with the /archive command
    python main.py export <id> [<id> ...]    export channels/categories by id and exit

Settings come from environment variables or a .env file next to this script:
    DISCORD_TOKEN   bot token (required)
    ARCHIVE_DIR     where zips are written (default: ../exports)
    GUILD_IDS       optional, comma-separated: register /archive only in these
                    servers, which makes it show up instantly
    VIEWER_URL      optional, printed into README.txt inside each archive
"""

import argparse
import asyncio
import logging
import os
import sys
from pathlib import Path

import discord

from archiver import EXPORTABLE, Exporter, Stats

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


def run_bot(token: str) -> None:
    guild_ids = [int(g) for g in os.environ.get("GUILD_IDS", "").replace(" ", "").split(",") if g]
    bot = discord.Bot(intents=make_intents(), debug_guilds=guild_ids or None)
    lock = asyncio.Lock()

    @bot.event
    async def on_ready() -> None:
        log.info("Logged in as %s, in %d server(s). Archives go to %s", bot.user, len(bot.guilds), out_dir())

    @bot.slash_command(
        name="archive",
        description="Сохранить канал, форум или целую категорию в архив",
        contexts={discord.InteractionContextType.guild},
        default_member_permissions=discord.Permissions(manage_guild=True),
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
    ) -> None:
        if lock.locked():
            await ctx.respond("⏳ Уже идёт другой экспорт, дождитесь его окончания.", ephemeral=True)
            return
        if not isinstance(channel, (discord.CategoryChannel, *EXPORTABLE)):
            await ctx.respond("Этот тип канала архивировать нельзя.", ephemeral=True)
            return

        async with lock:
            title = channel.name
            await ctx.respond(f"Начинаю архивировать **{title}**. Прогресс будет в сообщении ниже.", ephemeral=True)

            # Interaction tokens expire after 15 minutes, so progress goes into
            # an ordinary message that the bot keeps editing.
            status: discord.Message | None = None
            try:
                status = await ctx.channel.send(progress_text(title, Stats()))
            except discord.HTTPException:
                log.warning("Cannot post in #%s, progress only in the console.", ctx.channel)

            async def on_progress(st: Stats) -> None:
                text = progress_text(title, st)
                log.info(text.replace("\n", " | ").replace("**", ""))
                if status:
                    try:
                        await status.edit(content=text)
                    except discord.HTTPException:
                        pass

            exporter = Exporter(ctx.guild, [channel], out_dir(), progress=on_progress)
            try:
                zip_path = await exporter.run()
            except Exception as e:
                log.exception("export failed")
                text = f"❌ Экспорт **{title}** прервался: `{type(e).__name__}: {e}`"[:1990]
            else:
                text = done_text(title, exporter.stats, zip_path)
                log.info("Done: %s", zip_path)
            if status:
                try:
                    await status.edit(content=text)
                    return
                except discord.HTTPException:
                    pass
            try:
                await ctx.followup.send(text, ephemeral=True)
            except discord.HTTPException:
                pass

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
    args = parser.parse_args()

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
