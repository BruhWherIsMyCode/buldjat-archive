# Archive format (version 1)

```
manifest.json                         everything except the messages
messages/<channel or thread id>.json  messages of one channel or thread, oldest first
media/attachments/<channel id>/<attachment id>_<filename>
media/avatars/<avatar hash>.png
media/emojis/<emoji id>.png|gif
media/stickers/<sticker id>.png|gif
media/embeds/<sha1 of url>.<ext>      images, thumbnails, icons and gif videos from embeds
media/guild/<icon hash>.png
README.txt                            short note in Russian on how to open the archive
```

An archive is one zip file. The exporter compresses JSON and text files and stores media uncompressed, so the viewer can read each image straight out of the zip without unpacking it.

The files keep IDs as strings, because Discord IDs are too large for a JavaScript number. Dates use ISO 8601 in UTC. The exporter leaves out optional fields that have no value.

## manifest.json

```jsonc
{
  "format": "discord-museum-archive",
  "version": 1,
  "exported_at": "2026-12-21T18:11:00+00:00",
  "guild": { "id": "…", "name": "…", "icon": "media/guild/….png" },
  "targets": ["…"],                    // the channel or category picked in /archive
  "channels": [ Channel, … ],          // in Discord's order, each channel followed by its threads
  "users": { "<id>": User },
  "roles": { "<id>": { "name": "…", "color": "#rrggbb" | null } },
  "channel_names": { "<id>": "…" },    // all channels on the server, for #mentions
  "stats": { "channels": 12, "messages": 395, "files": 46, "bytes": 73540 },
  "failed_downloads": [ { "path": "…", "url": "…", "error": "HTTP 404" } ],
  "warnings": [ "…" ]                  // written for people, in Russian
}
```

### Channel

| field | meaning |
| --- | --- |
| `id`, `name`, `created_at`, `position` | |
| `type` | `text`, `announcement`, `forum`, `media`, `voice`, `stage`, `thread` or `forum_post` |
| `category` | `{ id, name, position }` |
| `topic`, `nsfw` | |
| `messages_file`, `message_count`, `pinned_count` | A channel with no messages has no `messages_file`. Forums have none either, because their posts are threads. |
| `skipped` | The reason the bot could not read the channel |
| `incomplete` | True if an error stopped the export partway through the history |
| `tags`, `default_reaction` | Forums only. `tags` is a list of `{ id, name, emoji, moderated }`. |
| `parent_id`, `owner_id`, `archived`, `locked`, `private`, `archive_timestamp`, `applied_tags` | Threads and forum posts only. The first message of a forum post has the same ID as the post. |

### User

```json
{ "name": "anna_k", "display_name": "Аня-куратор", "global_name": "Анна", "bot": false,
  "avatar": "media/avatars/….png", "color": "#e67e22" }
```

`display_name` is the name Discord showed next to their messages. That is the server nickname if the user was still a member when the export ran, and their global name or username otherwise. `color` is the color of their highest colored role.

## messages/<id>.json

Each file is an array of messages.

| field | meaning |
| --- | --- |
| `id`, `author`, `content`, `created_at`, `edited_at`, `pinned` | `author` is a user ID |
| `type` | The py-cord name of the message type, such as `default`, `reply`, `application_command`, `pins_add`, `thread_created` or `new_member`. Types py-cord does not know look like `unknown_69`. |
| `type_id` | The number Discord uses for the type. The exporter saves it for every type except plain messages and replies. |
| `system_text` | Discord's English text for a system message, when py-cord can produce one |
| `interaction` | `{ user, name }` for a bot reply to a slash command. It names who ran which command. |
| `webhook` | `{ name, avatar }`. Each webhook message carries its own name and picture. |
| `reference` | `{ message_id, channel_id, forward, author, content, has_media, deleted }`. For a reply, `author` and the first 300 characters of `content` preview the original message. |
| `attachments` | A list of `{ id, filename, size, path, url, content_type, width, height, description, duration, spoiler, voice }`. `path` points into the zip. `url` is the original link without its expiring signature. |
| `embeds` | Discord's embed objects, plus `_local` with the zip paths of `image`, `thumbnail`, `video`, `author_icon` and `footer_icon` |
| `reactions` | A list of `{ emoji: { name, id, animated, path }, count }` |
| `stickers` | A list of `{ id, name, format, path }` |
| `poll` | `{ question, multiple, expires_at, total_votes, answers: [{ text, votes, emoji }] }` |
| `forwarded` | A list of `{ content, created_at, attachments, embeds }` |

A message can point to a file that is missing from the zip, if the download failed. `failed_downloads` in the manifest lists those files.
