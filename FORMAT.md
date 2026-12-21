# Archive format (version 1)

One zip file. JSON and text files are deflated; media is stored uncompressed, so the viewer can serve each image as a slice of the zip without unpacking it.

```
manifest.json                         everything except messages
messages/<channel or thread id>.json  messages of one channel or thread, oldest first
media/attachments/<channel id>/<attachment id>_<filename>
media/avatars/<avatar hash>.png
media/emojis/<emoji id>.png|gif
media/stickers/<sticker id>.png|gif
media/embeds/<sha1 of url>.<ext>      images, thumbnails, icons and gif videos from embeds
media/guild/<icon hash>.png
README.txt                            short note in Russian on how to open the archive
```

All IDs are strings (Discord snowflakes do not fit in a JavaScript number). Dates are ISO 8601 in UTC. Optional fields are left out when empty.

## manifest.json

```jsonc
{
  "format": "discord-museum-archive",
  "version": 1,
  "exported_at": "2026-12-21T18:11:00+00:00",
  "guild": { "id": "…", "name": "…", "icon": "media/guild/….png" },
  "targets": ["…"],                    // what /archive was pointed at
  "channels": [ Channel, … ],          // categories' channels in Discord order, each followed by its threads
  "users": { "<id>": User },
  "roles": { "<id>": { "name": "…", "color": "#rrggbb" | null } },
  "channel_names": { "<id>": "…" },    // every channel on the server, to show #mentions
  "stats": { "channels": 12, "messages": 395, "files": 46, "bytes": 73540 },
  "failed_downloads": [ { "path": "…", "url": "…", "error": "HTTP 404" } ],
  "warnings": [ "…" ]                  // human-readable, in Russian
}
```

### Channel

| field | notes |
| --- | --- |
| `id`, `name`, `created_at`, `position` | |
| `type` | `text`, `announcement`, `forum`, `media`, `voice`, `stage`, `thread`, `forum_post` |
| `category` | `{ id, name, position }` |
| `topic`, `nsfw` | |
| `messages_file`, `message_count`, `pinned_count` | `messages_file` is missing when there are no messages (and for forums, whose posts are threads) |
| `skipped` | reason, when the bot could not read the channel |
| `incomplete` | true if history stopped early because of an error |
| `tags`, `default_reaction` | forums: `[{ id, name, emoji, moderated }]` |
| `parent_id`, `owner_id`, `archived`, `locked`, `private`, `archive_timestamp`, `applied_tags` | threads and forum posts. A forum post's first message has the same ID as the post. |

### User

`{ name, display_name, global_name?, bot, avatar, color? }`. `display_name` is the server nickname if the member was still on the server during the export. `color` is their role colour.

## messages/<id>.json

An array of messages:

| field | notes |
| --- | --- |
| `id`, `author`, `content`, `created_at`, `edited_at?`, `pinned?` | `author` is a user ID |
| `type` | discord.py-style name: `default`, `reply`, `pins_add`, `thread_created`, `new_member`, `thread_starter_message`, … |
| `system_text?` | Discord's English text for system messages |
| `webhook?` | `{ name, avatar }`. Webhook messages carry their own name and picture |
| `reference?` | `{ message_id, channel_id?, forward?, author?, content?, has_media?, deleted? }`. For replies, `author` and `content` (first 300 characters) preview the original. |
| `attachments?` | `[{ id, filename, size, path, url, content_type?, width?, height?, description?, duration?, spoiler?, voice? }]`. `path` points into the zip; `url` is the original link without its expiring signature. |
| `embeds?` | Discord's embed objects, plus `_local: { image?, thumbnail?, video?, author_icon?, footer_icon? }` paths |
| `reactions?` | `[{ emoji: { name, id?, animated?, path? }, count }]` |
| `stickers?` | `[{ id, name, format, path? }]` |
| `poll?` | `{ question, multiple, expires_at, total_votes, answers: [{ text, votes, emoji }] }` |
| `forwarded?` | `[{ content, created_at, attachments, embeds }]` |

A file listed in a message may be missing from the zip if its download failed. Such files are listed in `failed_downloads`.
