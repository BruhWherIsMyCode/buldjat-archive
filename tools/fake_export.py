"""Run the real exporter against a fake server, with no Discord connection.

Builds py-cord objects from hand-written API payloads (a "Музей" category with
a text channel, threads, a forum with tags, an announcement channel and a
channel the bot cannot read), serves fake media from a local HTTP server, runs
Exporter and leaves a sample zip for the viewer.

    exporter/.venv/Scripts/python tools/fake_export.py [--out samples]
"""

from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import random
import struct
import sys
import zlib
from pathlib import Path

from aiohttp import web

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "exporter"))

import discord  # noqa: E402
from discord.state import ConnectionState  # noqa: E402

import archiver  # noqa: E402

rnd = random.Random(42)
DISCORD_EPOCH = 1420070400000
_inc = 0


def snowflake(when: dt.datetime) -> str:
    global _inc
    _inc = (_inc + 1) % 4096
    return str(((int(when.timestamp() * 1000) - DISCORD_EPOCH) << 22) | _inc)


def ts(when: dt.datetime) -> str:
    return when.isoformat()


# ------------------------------------------------------------- fake media


def png(width: int, height: int, color: tuple[int, int, int]) -> bytes:
    r, g, b = color
    rows = []
    for y in range(height):
        row = bytearray([0])
        for x in range(width):
            shade = 0.75 + 0.25 * (((x // 16) + (y // 16)) % 2)  # checker pattern
            row += bytes((int(r * shade), int(g * shade), int(b * shade)))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 6))
        + chunk(b"IEND", b"")
    )


async def media_handler(request: web.Request) -> web.Response:
    path = request.path
    if "missing" in path:
        return web.Response(status=404)
    if "proxy401" in path:  # Discord's image proxy sometimes refuses; the exporter must fall back
        return web.Response(status=401)
    seed = zlib.crc32(path.encode())
    color = ((seed >> 16) & 0xFF, (seed >> 8) & 0xFF, seed & 0xFF)
    if path.endswith((".png", ".gif", ".jpg", ".webp")) or "/avatars/" in path or "/icons/" in path:
        w, h = 128, 128
        if "/attachments/" in path or "/embeds/" in path:
            w, h = (480, 320) if seed % 2 else (320, 420)
        return web.Response(body=png(w, h, color), content_type="image/png")
    return web.Response(body=b"fake file content " * 64, content_type="application/octet-stream")


# ----------------------------------------------------------- fake server

GUILD_ID = "900000000000000001"
BOT_ID = "900000000000000002"
VIEW_AND_HISTORY = 1024 | 65536

PEOPLE = [
    ("anna_k", "Анна", "Аня-куратор", "#e67e22"),
    ("dmitry", "Дмитрий", None, "#3498db"),
    ("kot_vasya", "Вася", "Кот Василий", None),
    ("olga.m", "Ольга", None, "#9b59b6"),
    ("grisha", None, None, None),
    ("leshiy", "Леший", "леший 🌲", "#2ecc71"),
]


class FakeServer:
    def __init__(self, base: str) -> None:
        self.base = base
        self.state = ConnectionState(
            dispatch=lambda *a, **k: None,
            handlers={},
            hooks={},
            http=None,
            loop=asyncio.get_running_loop(),
            intents=discord.Intents.default(),
            member_cache_flags=discord.MemberCacheFlags.none(),
            chunk_guilds_at_startup=False,
        )
        self.state.user = discord.ClientUser(
            state=self.state,
            data={"id": BOT_ID, "username": "Архиватор", "discriminator": "0", "avatar": None, "bot": True},
        )
        self.users: list[dict] = []
        self.roles: list[dict] = [
            {"id": GUILD_ID, "name": "@everyone", "permissions": str(VIEW_AND_HISTORY | 2048), "position": 0, "color": 0},
            {"id": "900000000000000010", "name": "Бот", "permissions": str(VIEW_AND_HISTORY | 2048), "position": 1, "color": 0},
        ]
        for i, (username, global_name, nick, color) in enumerate(PEOPLE):
            uid = str(910000000000000000 + i)
            role_ids = []
            if color:
                rid = str(920000000000000000 + i)
                self.roles.append({"id": rid, "name": f"роль-{username}", "permissions": "0",
                                   "position": 2 + i, "color": int(color[1:], 16)})
                role_ids.append(rid)
            self.users.append({
                "user": {"id": uid, "username": username, "global_name": global_name,
                         "discriminator": "0", "avatar": f"a{i:031d}" if i != 4 else None},
                "nick": nick, "roles": role_ids,
            })
        for r in self.roles:
            r.setdefault("colors", {"primary_color": r["color"], "secondary_color": None, "tertiary_color": None})
        # someone who left the server: no member data, plain user
        self.left_user = {"id": "919999999999999999", "username": "ушедший_навсегда",
                          "global_name": "Ушедший", "discriminator": "0", "avatar": "b" * 32}

        start = dt.datetime(2021, 3, 1, 12, 0, tzinfo=dt.timezone.utc)
        self.ids = {
            "museum": snowflake(start),
            "history": snowflake(start),
            "forum": snowflake(start),
            "news": snowflake(start),
            "secret": snowflake(start),
            "general": snowflake(start),
        }
        self.tags = [
            {"id": snowflake(start), "name": "Мемы", "moderated": False, "emoji_id": None, "emoji_name": "😂"},
            {"id": snowflake(start), "name": "Арт", "moderated": False, "emoji_id": None, "emoji_name": "🎨"},
            {"id": snowflake(start), "name": "Легенды", "moderated": True, "emoji_id": None, "emoji_name": "🏛️"},
        ]
        deny_all = [{"id": GUILD_ID, "type": 0, "allow": "0", "deny": str(VIEW_AND_HISTORY)},
                    {"id": "900000000000000010", "type": 0, "allow": "0", "deny": str(VIEW_AND_HISTORY)}]
        channels = [
            {"id": self.ids["museum"], "type": 4, "name": "Музей", "position": 3},
            {"id": self.ids["history"], "type": 0, "name": "история-сервера", "position": 0, "parent_id": self.ids["museum"],
             "topic": "Как всё начиналось. Сообщения с 2021 года."},
            {"id": self.ids["forum"], "type": 15, "name": "мемы-и-арт", "position": 1, "parent_id": self.ids["museum"],
             "topic": "Лучшее творчество участников", "available_tags": self.tags,
             "default_reaction_emoji": {"emoji_id": None, "emoji_name": "⭐"}},
            {"id": self.ids["news"], "type": 5, "name": "старые-новости", "position": 2, "parent_id": self.ids["museum"]},
            {"id": self.ids["secret"], "type": 0, "name": "закрытый-архив", "position": 3, "parent_id": self.ids["museum"],
             "permission_overwrites": deny_all},
            {"id": self.ids["general"], "type": 0, "name": "общий", "position": 0},
        ]
        guild_data = {
            "id": GUILD_ID, "name": "Тёплый ламповый сервер", "icon": "c" * 32, "owner_id": self.users[0]["user"]["id"],
            "roles": self.roles, "channels": channels, "threads": [], "emojis": [], "stickers": [],
            "features": [], "member_count": len(self.users) + 1, "large": False,
            "members": [
                {"user": {"id": BOT_ID, "username": "Архиватор", "discriminator": "0", "avatar": None, "bot": True},
                 "roles": ["900000000000000010"], "joined_at": ts(start)},
                *[{**m, "joined_at": ts(start)} for m in self.users],
            ],
        }
        self.guild = self.state._add_guild_from_data(guild_data)
        self.messages: dict[int, list[dict]] = {}
        self.threads: dict[int, list[dict]] = {}  # parent id -> thread payloads
        self.active: list[dict] = []
        self.start = start
        self._build()

    # ---------------------------------------------------------- payloads

    def author(self, i: int) -> tuple[dict, dict | None]:
        if i < 0:
            return self.left_user, None
        m = self.users[i]
        return m["user"], {"roles": m["roles"], "nick": m["nick"], "joined_at": ts(self.start)}

    def attachment(self, when: dt.datetime, name: str, ctype: str, w: int | None = None, h: int | None = None, **extra) -> dict:
        aid = snowflake(when)
        url = f"{self.base}/attachments/{self.ids['history']}/{aid}/{name}?ex=abc&is=def&hm=123"
        return {"id": aid, "filename": name, "size": rnd.randint(20_000, 4_000_000), "url": url, "proxy_url": url,
                "content_type": ctype, **({"width": w, "height": h} if w else {}), **extra}

    def msg(self, channel_id: str, when: dt.datetime, who: int, content: str = "", **extra) -> dict:
        user, member = self.author(who)
        data = {
            "id": extra.pop("id", None) or snowflake(when), "channel_id": channel_id, "guild_id": GUILD_ID,
            "author": user, "content": content, "timestamp": ts(when), "edited_timestamp": None,
            "tts": False, "mention_everyone": False, "mentions": [], "mention_roles": [],
            "attachments": [], "embeds": [], "pinned": False, "type": 0, "flags": 0,
        }
        if member and not extra.get("webhook_id") and "author" not in extra:
            data["member"] = member
        data.update(extra)
        self.messages.setdefault(int(channel_id), []).append(data)
        return data

    def thread(self, parent_id: str, when: dt.datetime, name: str, owner: int, *, archived: bool = True,
               tags: list[str] | None = None, thread_id: str | None = None) -> dict:
        data = {
            "id": thread_id or snowflake(when), "guild_id": GUILD_ID, "parent_id": parent_id, "type": 11, "name": name,
            "owner_id": self.users[owner]["user"]["id"], "message_count": 0, "member_count": 3,
            "rate_limit_per_user": 0,
            "thread_metadata": {"archived": archived, "auto_archive_duration": 10080,
                                "archive_timestamp": ts(when + dt.timedelta(days=7)), "locked": False,
                                "create_timestamp": ts(when)},
        }
        if tags:
            data["applied_tags"] = tags
        (self.threads.setdefault(int(parent_id), []) if archived else self.active).append(data)
        return data

    def _build(self) -> None:
        H = self.ids["history"]
        uid = [m["user"]["id"] for m in self.users]
        role_anna = self.users[0]["roles"][0]
        t = self.start

        # --- a long text channel, a few hundred messages over three years
        lines = [
            "привет всем!", "кто идёт сегодня в войс?", "я тут", "ахаха", "это было легендарно",
            "**важно**: завтра ивент в 19:00 по МСК", "кто-нибудь помнит, как назывался тот бот?",
            "*тихо вздыхает*", "смотрите что нашёл", "||спойлер: в конце все умерли||", "ну и ну 😄",
            "> цитата дня\nи мой комментарий", "`код` и ~~зачёркнутое~~ и __подчёркнутое__",
            "ссылка: https://example.com/статья", "[замаскированная ссылка](https://example.org)",
            "доброе утро ☀️", "спокойной ночи", "так и знал", "+1", "лол",
        ]
        first = self.msg(H, t, 0, "# Добро пожаловать в музей!\nЗдесь хранится история сервера с самого начала. "
                         f"Правила в <#{self.ids['general']}>, вопросы к <@{uid[0]}>. <:muzei:930000000000000001>",
                         pinned=True, mentions=[{**self.users[0]["user"], "member": {"roles": [role_anna], "joined_at": ts(t)}}])
        self.msg(H, t + dt.timedelta(minutes=1), -1, "", type=7)  # member join
        current = t + dt.timedelta(minutes=5)
        thread_starter = None
        replies_to = first
        for i in range(320):
            current += dt.timedelta(minutes=rnd.choice([1, 2, 3, 15, 60, 300, 1440, 4000]))
            who = rnd.choice([0, 1, 1, 2, 3, 3, 4, 5, -1])
            extra: dict = {}
            text = rnd.choice(lines)
            if i % 37 == 5:
                extra["attachments"] = [self.attachment(current, f"скрин_{i}.png", "image/png", 480, 320)]
            if i % 53 == 7:
                extra["attachments"] = [self.attachment(current, f"photo{i}.jpg", "image/jpeg", 320, 420),
                                        self.attachment(current, f"photo{i}b.jpg", "image/jpeg", 480, 320)]
            if i % 41 == 9:
                extra["message_reference"] = {"message_id": replies_to["id"], "channel_id": H, "guild_id": GUILD_ID}
                extra["referenced_message"] = replies_to
                extra["type"] = 19
            if i % 29 == 3:
                extra["reactions"] = [
                    {"emoji": {"id": None, "name": "😂"}, "count": rnd.randint(1, 12), "me": False},
                    {"emoji": {"id": "930000000000000002", "name": "pepe_ok", "animated": False}, "count": 3, "me": False},
                ]
            if i % 61 == 11:
                extra["edited_timestamp"] = ts(current + dt.timedelta(minutes=3))
            if i in (40, 150, 260):
                extra["pinned"] = True
            m = self.msg(H, current, who, text, **extra)
            if i % 41 == 0:
                replies_to = m
            if i == 100:
                thread_starter = m
        # a reply to a message that was deleted
        current += dt.timedelta(hours=2)
        self.msg(H, current, 2, "а где сообщение, на которое я отвечаю?", type=19,
                 message_reference={"message_id": "1000", "channel_id": H, "guild_id": GUILD_ID},
                 referenced_message=None)
        # pin notice
        self.msg(H, current + dt.timedelta(minutes=1), 0, "", type=6,
                 message_reference={"message_id": first["id"], "channel_id": H, "guild_id": GUILD_ID})
        # rich embed + link preview + gif
        current += dt.timedelta(days=1)
        self.msg(H, current, 1, "Итоги года https://example.com/itogi", embeds=[
            {"type": "rich", "title": "Итоги 2023 года", "url": "https://example.com/itogi",
             "description": "Сервер вырос до **500** участников.\nСпасибо всем!", "color": 0x5865F2,
             "fields": [{"name": "Сообщений", "value": "1 234 567", "inline": True},
                        {"name": "Ивентов", "value": "48", "inline": True},
                        {"name": "Лучший мем", "value": "тот самый кот", "inline": False}],
             "author": {"name": "Администрация", "icon_url": f"{self.base}/icons/admin.png"},
             "footer": {"text": "Музей сервера", "icon_url": f"{self.base}/icons/footer.png"},
             "thumbnail": {"url": f"{self.base}/embeds/thumb.png", "proxy_url": f"{self.base}/embeds/thumb.png", "width": 128, "height": 128},
             "timestamp": ts(current)},
        ])
        self.msg(H, current + dt.timedelta(minutes=2), 3, "https://example.com/kartinka.png", embeds=[
            {"type": "image", "url": "https://example.com/kartinka.png",
             "thumbnail": {"url": "https://example.com/kartinka.png", "proxy_url": f"{self.base}/embeds/kartinka.png", "width": 480, "height": 320}},
        ])
        self.msg(H, current + dt.timedelta(minutes=3), 5, "https://example.com/missing.png", embeds=[
            {"type": "image", "url": "https://example.com/missing.png",
             "thumbnail": {"url": "https://example.com/missing.png", "proxy_url": f"{self.base}/embeds/missing.png", "width": 480, "height": 320}},
        ])
        # files: video, pdf, voice message, spoiler image, sticker, poll, webhook, forward
        current += dt.timedelta(hours=5)
        self.msg(H, current, 2, "видео с ивента и протокол", attachments=[
            self.attachment(current, "ивент.mp4", "video/mp4", 640, 360),
            self.attachment(current, "протокол собрания.pdf", "application/pdf"),
        ])
        self.msg(H, current + dt.timedelta(minutes=1), 4, "", flags=8192, attachments=[
            self.attachment(current, "voice-message.ogg", "audio/ogg", duration_secs=7.5, waveform="AAAA"),
        ])
        self.msg(H, current + dt.timedelta(minutes=2), 3, "не открывайте", attachments=[
            self.attachment(current, "SPOILER_страшно.png", "image/png", 480, 320),
        ])
        self.msg(H, current + dt.timedelta(minutes=3), 5, "", sticker_items=[
            {"id": "940000000000000001", "name": "Котик машет", "format_type": 1},
        ])
        self.msg(H, current + dt.timedelta(minutes=4), 0, "", poll={
            "question": {"text": "Что сохранить в музее в первую очередь?"},
            "answers": [{"answer_id": 1, "poll_media": {"text": "Мемы", "emoji": {"id": None, "name": "😂"}}},
                        {"answer_id": 2, "poll_media": {"text": "Арт"}},
                        {"answer_id": 3, "poll_media": {"text": "Всё!"}}],
            "expiry": ts(current + dt.timedelta(days=1)), "allow_multiselect": False, "layout_type": 1,
            "results": {"is_finalized": True, "answer_counts": [
                {"id": 1, "count": 14, "me_voted": False}, {"id": 2, "count": 6, "me_voted": False},
                {"id": 3, "count": 31, "me_voted": False}]},
        })
        self.msg(H, current + dt.timedelta(minutes=5), 0, "Напоминание: голосование до пятницы",
                 webhook_id="950000000000000001",
                 author={"id": "950000000000000001", "username": "Новостной бот", "discriminator": "0000",
                         "avatar": "d" * 32, "bot": True})
        self.msg(H, current + dt.timedelta(minutes=6), 1, "", flags=16384,
                 message_reference={"type": 1, "message_id": "960000000000000001", "channel_id": self.ids["general"], "guild_id": GUILD_ID},
                 message_snapshots=[{"message": {"type": 0, "content": "Пересланное сообщение из #общий **с форматированием**",
                                                 "embeds": [], "attachments": [], "timestamp": ts(current - dt.timedelta(days=30)),
                                                 "edited_timestamp": None, "flags": 0, "mentions": [], "mention_roles": []}}])

        # slash command reply, a Discord system notice of an unknown type, a Tenor gif, a refused proxy
        current += dt.timedelta(hours=1)
        self.msg(H, current, 0, "", type=20, webhook_id="970000000000000001",
                 author={"id": "970000000000000001", "username": "Экономика", "discriminator": "0000", "avatar": "e" * 32, "bot": True},
                 interaction={"id": "1", "type": 2, "name": "balance", "user": self.users[3]["user"]},
                 embeds=[{"type": "rich", "title": "Баланс", "description": "У тебя **1 500** монет", "color": 0xF1C40F}])
        self.msg(H, current + dt.timedelta(minutes=1), 0, "", type=69,
                 author={"id": "643945264868098049", "username": "discord", "global_name": "Discord", "discriminator": "0", "avatar": None, "bot": True})
        self.msg(H, current + dt.timedelta(minutes=2), 2, "https://tenor.com/view/cat-hello", embeds=[
            {"type": "gifv", "url": "https://tenor.com/view/cat-hello", "title": "Cat Hello GIF - Discover & Share GIFs",
             "provider": {"name": "Tenor", "url": "https://tenor.co"},
             "thumbnail": {"url": f"{self.base}/orig/cat.png", "proxy_url": f"{self.base}/embeds/cat.png", "width": 320, "height": 240},
             "video": {"url": f"{self.base}/orig/cat.mp4", "proxy_url": f"{self.base}/embeds/cat.mp4", "width": 320, "height": 240}},
        ])
        self.msg(H, current + dt.timedelta(minutes=3), 5, "картинка через прокси", embeds=[
            {"type": "image", "url": f"{self.base}/orig/refused.png",
             "thumbnail": {"url": f"{self.base}/orig/refused.png", "proxy_url": f"{self.base}/proxy401/refused.png", "width": 480, "height": 320}},
        ])

        # --- a thread started from a message in the text channel
        th = self.thread(H, dt.datetime.fromisoformat(thread_starter["timestamp"]), "Обсуждение ивента", 1,
                         thread_id=thread_starter["id"])
        thread_starter["thread"] = th
        tt = dt.datetime.fromisoformat(thread_starter["timestamp"])
        self.msg(H, tt, 1, "", type=18, message_reference={"message_id": th["id"], "channel_id": th["id"], "guild_id": GUILD_ID})
        for k in range(12):
            self.msg(th["id"], tt + dt.timedelta(minutes=5 * k + 1), rnd.choice([0, 1, 3, 5]),
                     rnd.choice(["согласен", "а я против", "давайте в субботу", "в 19:00?", "ок", "👍"]),
                     **({"pinned": True} if k == 4 else {}))
        # an active (non-archived) thread too
        active = self.thread(H, current, "Флуд-ветка", 5, archived=False)
        for k in range(5):
            self.msg(active["id"], current + dt.timedelta(minutes=k), rnd.choice([2, 4, 5]), f"флуд номер {k + 1}")

        # --- forum posts
        F = self.ids["forum"]
        topics = [
            ("Кот Василий в шляпе", [0], "Нарисовал нашего кота, оцените"),
            ("Тот самый мем про пельмени", [0, 2], "Помните? Это было в 2021"),
            ("Фан-арт к годовщине", [1], "Сделала к 2-летию сервера ❤️"),
            ("Подборка мемов за 2022", [0], "Собрал всё лучшее за год"),
            ("Пиксель-арт логотипа", [1, 2], "Новая версия логотипа в пиксельном стиле"),
            ("Пост без картинки", [], "Просто текстовый пост, чтобы проверить карточку без превью. " * 3),
        ]
        ft = self.start + dt.timedelta(days=40)
        for n, (title, tag_idx, text) in enumerate(topics):
            ft += dt.timedelta(days=rnd.randint(20, 90))
            post = self.thread(F, ft, title, n % len(self.users), tags=[self.tags[i]["id"] for i in tag_idx],
                               archived=n != 0)
            starter_extra: dict = {"id": post["id"]}
            if n != 5:
                starter_extra["attachments"] = [self.attachment(ft, f"art_{n}.png", "image/png", 480, 320)]
            starter_extra["reactions"] = [{"emoji": {"id": None, "name": "⭐"}, "count": rnd.randint(3, 40), "me": False}]
            if n == 1:
                starter_extra["pinned"] = True
            self.msg(post["id"], ft, n % len(self.users), text, **starter_extra)
            for k in range(rnd.randint(2, 9)):
                self.msg(post["id"], ft + dt.timedelta(hours=k + 1), rnd.randrange(len(self.users)),
                         rnd.choice(["шедевр", "в рамочку и в музей", "ахах это гениально", "сохранил себе",
                                     "а можно в большем разрешении?", "🔥🔥🔥"]))

        # --- announcements
        N = self.ids["news"]
        nt = self.start + dt.timedelta(days=10)
        for k, text in enumerate(["Сервер открыт!", "У нас 100 участников 🎉", "Новые правила (см. закреп)",
                                  "Ивент: ночь настолок", "Сервер переезжает в новую категорию"]):
            nt += dt.timedelta(days=rnd.randint(30, 200))
            self.msg(N, nt, 0, f"@everyone {text}", mention_everyone=True, pinned=k == 2)

        # --- the forbidden channel has messages, but the bot must not see them
        self.msg(self.ids["secret"], self.start, 0, "секрет")

    # ------------------------------------------------------- monkeypatch

    def install(self) -> None:
        server = self
        state = self.state

        def channel_obj(cid: int):
            ch = server.guild.get_channel_or_thread(cid)
            if ch is None:
                for parent_list in [*server.threads.values(), server.active]:
                    for td in parent_list:
                        if int(td["id"]) == cid:
                            return discord.Thread(guild=server.guild, state=state, data=td)
            return ch

        async def history(self, *, limit=None, oldest_first=None, **_):
            if self.id == int(server.ids["secret"]):
                raise AssertionError("exporter read a channel it has no access to")
            for data in sorted(server.messages.get(self.id, []), key=lambda d: int(d["id"])):
                yield discord.Message(state=state, channel=channel_obj(self.id), data=data)

        async def archived_threads(self, *, private=False, joined=False, limit=None, before=None):
            if private:
                raise discord.Forbidden(_FakeResponse(403), "Missing Permissions")
            for td in server.threads.get(self.id, []):
                yield discord.Thread(guild=server.guild, state=state, data=td)

        async def active_threads(self):
            return [discord.Thread(guild=server.guild, state=state, data=td) for td in server.active]

        discord.abc.Messageable.history = history
        discord.TextChannel.archived_threads = archived_threads
        discord.ForumChannel.archived_threads = archived_threads
        discord.Guild.active_threads = active_threads


class _FakeResponse:
    def __init__(self, status: int) -> None:
        self.status = status
        self.reason = "Forbidden"


async def main_async(out: Path) -> Path:
    app = web.Application()
    app.router.add_get("/{tail:.*}", media_handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    archiver.CDN_BASE = base
    archiver.MEDIA_BASE = base
    discord.Asset.BASE = base

    try:
        server = FakeServer(base)
        server.install()
        museum = server.guild.get_channel(int(server.ids["museum"]))

        async def progress(st: archiver.Stats) -> None:
            print(f"  {st.channels_done}/{st.channels_total} {st.current!r} msgs={st.messages} files={st.files}")

        exporter = archiver.Exporter(server.guild, [museum], out, progress=progress, keep_folder=True)
        zip_path = await exporter.run()
        print("warnings:", *exporter.stats.warnings, sep="\n  ")
        print("failed downloads:", [f["path"] for f in exporter.failed])
        return zip_path
    finally:
        await runner.cleanup()


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(ROOT / "samples"))
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    zip_path = asyncio.run(main_async(out))
    print(f"\nSample archive: {zip_path} ({zip_path.stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
