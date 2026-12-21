# Discord channel archive

Saves Discord channels (messages, threads, forum posts, pins, images and files) into one zip, and shows that zip in a Discord-style website that runs entirely in the browser.

- `exporter/`: a py-cord bot with an `/archive` command. It runs on your own PC only while you export.
- `viewer/`: a static site (plain HTML, CSS and JS, no build step). People open the site and pick the zip. The file never leaves their device, so the site needs no server and costs nothing to host.
- `tools/fake_export.py`: runs the exporter against a fake server, for testing without Discord.
- `FORMAT.md`: what is inside the zip.

## 1. Create the bot

1. Go to <https://discord.com/developers/applications>, click **New Application**, and give it a name.
2. Open **Bot**, click **Reset Token** and copy the token. Treat it like a password.
3. On the same page, under **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it the bot gets empty messages.
4. Open **OAuth2 → URL Generator**. Tick the scopes `bot` and `applications.commands`, then these permissions:
   - View Channels
   - Read Message History
   - Send Messages (to post a progress message where `/archive` was used)
   - Manage Threads (only needed for private threads; public threads and forum posts work without it)

   Or use this link with your application ID filled in (it includes all four permissions):

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=17179937792
   ```
5. An admin with **Manage Server** opens the link and adds the bot to the server.

The bot also needs read access to the channels themselves. If a channel is hidden from the bot's role, the export skips it and says so.

## 2. Export

Requires Python 3.10 or newer.

```bash
cd exporter
python -m venv .venv
.venv\Scripts\activate          # Windows; on Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt
copy .env.example .env          # Linux/macOS: cp .env.example .env
```

Put the token in `.env`. Also set `GUILD_IDS` to the server ID (right-click the server icon, then **Copy Server ID**; this needs Developer Mode in Discord's settings). With `GUILD_IDS` set, the command appears immediately instead of after a delay.

Start the bot:

```bash
python main.py bot
```

Then in Discord type `/archive` and pick a channel, a forum or a whole category. Picking the **Музей** category exports every channel in it, with all threads and forum posts. Only members with Manage Server can see the command.

The bot posts a progress message and keeps it updated. When it finishes, the zip is in the `exports/` folder next to `exporter/`. Change the location with `ARCHIVE_DIR` in `.env`. Only one export runs at a time.

You can also export without the slash command, using channel or category IDs:

```bash
python main.py export 123456789012345678
```

### Before anyone deletes channels

Open the zip in the viewer and check it. The **Об архиве** page lists every channel with its message count, plus any warnings: channels the bot could not read, and files that failed to download. Once a channel is deleted, nothing can be recovered from it.

### What is saved and what is not

Saved: all messages in order, with author, date, edit time, replies, mentions, reactions (emoji and counts), pins, embeds, polls with results, stickers, forwarded messages, system messages, threads (active and archived), forum posts with their tags, and every attachment, avatar, custom emoji and embed image as a file. Discord's file links expire, so the files are downloaded during the export.

Not saved: earlier versions of edited messages (Discord does not keep them), who reacted (only the counts), deleted messages, animated Lottie stickers (only their name), the video behind YouTube-style embeds (only the link), and private threads unless the bot has Manage Threads.

## 3. Put the viewer online for free

The site is the `viewer/` folder. Any static host works. With GitHub Pages:

1. Create a GitHub repository and push this folder to it.
2. In the repository, open **Settings → Pages** and set **Source** to **GitHub Actions**.
3. The workflow in `.github/workflows/pages.yml` publishes `viewer/` on every push to `main`. The site appears at `https://<your-username>.github.io/<repo-name>/`.

Cloudflare Pages and Netlify also work: upload the `viewer` folder, or connect the repository and set the output directory to `viewer`. Both give a free `*.pages.dev` or `*.netlify.app` address. No domain needed.

You can try the viewer locally:

```bash
cd viewer
python -m http.server 8000
```

Then open <http://localhost:8000> and click **Посмотреть пример** to load the demo archive (fake data made by `tools/fake_export.py`).

## 4. Share the archive

The zip is not part of the site, so it needs its own place to live:

- **GitHub Releases** on the same repository: free, files up to 2 GB each, public.
- **Google Drive, Mega, Yandex Disk** or similar: share a download link.

Members download the zip and open it on the site. They can also open an unpacked folder.

If the archive is small (under 100 MB, GitHub's per-file limit), you can put it inside `viewer/`, for example `viewer/muzei.zip`. Then share `https://<site>/?archive=muzei.zip`, and the site opens it directly with no download step. `?archive=` also accepts a full URL, but only from hosts that allow cross-origin downloads.

## Testing without Discord

```bash
exporter/.venv/Scripts/python tools/fake_export.py     # Linux/macOS: exporter/.venv/bin/python
```

This builds a fake server with a category, a text channel with threads, a forum with tagged posts, an announcement channel and a channel the bot cannot read. It runs the real exporter against it and writes a zip to `samples/`. That zip is also the viewer's demo (`viewer/demo/demo.zip`).
