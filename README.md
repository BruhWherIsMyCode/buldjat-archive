# Discord channel archive

This project saves Discord channels into one zip file and shows that zip on a website that looks like Discord. The zip holds messages, threads, forum posts, pins, images and other files.

The `exporter/` folder has a py-cord bot with an `/archive` command. It runs on your own PC and only needs to be online while it exports. The `viewer/` folder is a static website made of plain HTML, CSS and JavaScript with no build step. A visitor opens the site and picks a zip, and the browser reads it on their device without uploading it, so the site needs no server. `tools/fake_export.py` runs the exporter against a fake server so you can test without Discord. `FORMAT.md` describes what is inside the zip.

## Create the bot

Open <https://discord.com/developers/applications>, click **New Application** and give it a name. On the **Bot** page, click **Reset Token** and copy the token. Keep it secret, because anyone with the token controls the bot. Lower on the Bot page, under **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it the bot receives messages with empty text.

Next, open **OAuth2 → URL Generator**. Tick the scopes `bot` and `applications.commands`. Then tick the permissions View Channels, Read Message History, Send Messages and Manage Threads. The bot uses Send Messages to post its progress in the channel where someone ran `/archive`. It needs Manage Threads only to read private threads. Public threads and forum posts work without it.

You can also use this link with your application ID filled in. It asks for the same four permissions.

```
https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=17179937792
```

An admin with the Manage Server permission opens the link and adds the bot to the server. The bot can only export channels its role can see. The export skips hidden channels and lists them in its warnings.

## Export

You need Python 3.10 or newer. Set up the bot like this:

```bash
cd exporter
python -m venv .venv
.venv\Scripts\activate          # Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt
copy .env.example .env          # Linux/macOS: cp .env.example .env
```

Put the token in `.env`. Also set `GUILD_IDS` to the server ID, so that `/archive` appears in Discord right away instead of after a delay. To copy the server ID, turn on Developer Mode in Discord's settings, then right-click the server icon and click **Copy Server ID**.

Start the bot:

```bash
python main.py bot
```

In Discord, type `/archive` and pick a channel, a forum or a category. If you pick the **Музей** category, the bot exports every channel in it with all threads and forum posts. Only members with Manage Server see the command. The bot posts a progress message and edits it as it goes. When it finishes, the zip is in the `exports/` folder next to `exporter/`. You can change that folder with `ARCHIVE_DIR` in `.env`. The bot runs one export at a time.

You can also export by channel or category ID without the slash command:

```bash
python main.py export 123456789012345678
```

Open the zip in the viewer and check it before anyone deletes the channels. Discord cannot bring back a deleted channel, so a missing message is lost for good. The **Об архиве** page lists each channel with its message count. It also lists channels the bot could not read and files it could not download.

The archive keeps each message with its author, date, edit time, reply, mentions, reaction counts and pin status. It also keeps embeds, polls with results, stickers, forwarded messages, system messages, the "used /command" line above bot replies, active and archived threads, and forum posts with their tags. The bot downloads attachments, avatars, custom emoji and embed images into the zip during the export, because Discord's file links expire.

Some things are missing from the archive. Discord does not keep earlier versions of edited messages, so the archive has only the last version. It has reaction counts but not who reacted. Deleted messages are gone. Animated Lottie stickers keep only their name, and YouTube embeds keep only the link. Private threads are missing unless the bot has Manage Threads.

## Put the viewer online for free

The site is the `viewer/` folder, and any static host can serve it. For GitHub Pages, push this folder to a public GitHub repository. In the repository, open **Settings → Pages** and set **Source** to **GitHub Actions**. The workflow in `.github/workflows/pages.yml` then publishes `viewer/` on each push to `main`, and the site appears at `https://<your-username>.github.io/<repo-name>/`.

Cloudflare Pages and Netlify work too. Upload the `viewer` folder, or connect the repository and set the output folder to `viewer`. Both give you a free `*.pages.dev` or `*.netlify.app` address, so you do not need a domain.

To try the viewer on your own PC, run:

```bash
cd viewer
python -m http.server 8000
```

Then open <http://localhost:8000> and click **Посмотреть пример**. The site loads `viewer/demo/demo.zip`, which holds fake data from `tools/fake_export.py`.

## Share the archive

The site does not include the zip, so you have to upload it somewhere else. GitHub Releases on the same repository is free, public and takes files up to 2 GB. Google Drive, Mega and Yandex Disk work as well. Members download the zip and open it on the site. They can also open a folder they unpacked the zip into.

An archive under 100 MB fits in the repository, because GitHub limits single files to 100 MB. Put it in `viewer/`, for example as `viewer/muzei.zip`, and share `https://<site>/?archive=muzei.zip`. That link opens the archive at once, with no download step. `?archive=` also accepts a full URL, but only from hosts that allow downloads from other sites.

## Test without Discord

```bash
exporter/.venv/Scripts/python tools/fake_export.py     # Linux/macOS: exporter/.venv/bin/python
```

The script builds a fake server with one category. The category has a text channel with threads, a forum with tagged posts, an announcement channel and a channel the bot cannot read. The script runs the real exporter against that server and writes a zip to `samples/`. The viewer's demo archive is a copy of that zip.
