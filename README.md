# Discord channel archive

This project saves Discord channels into one zip file and shows that zip on a website that looks like Discord. The zip holds messages, threads, forum posts, pins, images and other files.

The `exporter/` folder has a py-cord bot with an `/archive` command. It runs on your own PC and only needs to be online while it exports. The `viewer/` folder is a static website made of plain HTML, CSS and JavaScript with no build step. A visitor opens the site and picks a zip, and the browser reads it on their device without uploading it, so the site needs no server. `tools/fake_export.py` runs the exporter against a fake server so you can test without Discord. `FORMAT.md` describes what is inside the zip.

## Create the bot

Open <https://discord.com/developers/applications>, click **New Application** and give it a name. On the **Bot** page, click **Reset Token** and copy the token. Keep it secret, because anyone with the token controls the bot. Lower on the Bot page, under **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it the bot receives messages with empty text.

Next, open **OAuth2 → URL Generator**. Tick the scopes `bot` and `applications.commands`. Then tick the permissions View Channels, Read Message History and Manage Threads. The bot needs Manage Threads only to read private threads. Public threads and forum posts work without it. The bot does not post in the server, so it needs no permission to send messages there.

You can also use this link with your application ID filled in. It asks for the same three permissions.

```
https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=17179935744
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

In Discord, type `/archive` and pick a channel, a forum or a category. If you pick the **Музей** category, the bot exports every channel in it with all threads and forum posts.

Only members with the Administrator permission and the users listed in `ALLOWED_USER_IDS` in `.env` can run the command. The list is empty by default. Other members see the command, but the bot answers them with "Нет доступа." and only they can see that reply. If the bot cannot see or read the channel you picked, it answers "Не вижу канала!".

Before it starts, the bot checks that it can message you in DMs, and it delivers nothing during that check. If your DMs are closed, the bot tells you so and does not export. If they are open, the bot posts nothing in the server. It exports one channel at a time. If someone runs `/archive` while another export is going, the bot tells them how many archives are ahead and starts theirs when those finish. A channel that is already waiting cannot be added twice.

An archive up to 9 MB arrives in your DMs as a file, because Discord limits bot uploads to 10 MB. `DM_LIMIT_MB` changes that size. A bigger archive goes to OneDrive, and you get one DM with a link that works for 24 hours. If OneDrive is not set up or the upload fails, the DM gives the archive size instead and the zip stays in the `exports/` folder next to `exporter/`. The bot also keeps every zip there, and `ARCHIVE_DIR` in `.env` changes that folder.

### Big archives on SharePoint

The bot can upload archives that are too big for DMs to a SharePoint site in Microsoft 365 and DM one message with a download link. The bot signs in as its own app, so neither the link nor the file carries anyone's name. The app can reach only the one site you grant it. The link works for anyone who has it, is view-only and stops working after 24 hours (`ONEDRIVE_LINK_HOURS` changes that). Microsoft does not let an app put a password on a link, so if you want one, add it in SharePoint's Share dialog yourself.

The site keeps one archive per channel, named after the channel and its ID. When someone runs `/archive` on a channel that already has an archive there, the bot does not export again. It sends a new 24-hour link to that archive and says when the archive was made. To make a new archive and replace the old one, run `/archive` with `заново: True`.

A Microsoft 365 admin sets this up once, in four steps.

First, create the site. In the SharePoint admin center, open **Sites → Active sites → Create → Communication site** and give it a neutral name such as `archive`. Then open the site in **Active sites**, and under **Settings → External file sharing** choose **Anyone**. Put the site address, for example `https://yourtenant.sharepoint.com/sites/archive`, into `.env` as `SHAREPOINT_SITE`.

Second, register the app. Open <https://entra.microsoft.com> and go to **Applications → App registrations → New registration**. Name it `Discord Archive Bot`, keep "Single tenant only", leave the redirect URI empty and click **Register**. Copy the **Application (client) ID** and the **Directory (tenant) ID** from the Overview page into `.env` as `MS_CLIENT_ID` and `MS_TENANT_ID`. Under **Authentication**, set **Allow public client flows** to **Yes** and save, because the grant step below signs in with a code.

Third, give the app its permissions. Under **Certificates & secrets**, create a client secret and copy its **Value** into `.env` as `MS_CLIENT_SECRET`. The secret expires after the time you pick, and the bot stops uploading until you put a new one in `.env`. Under **API permissions**, add the Microsoft Graph **application** permission `Sites.Selected` and the **delegated** permission `Sites.FullControl.All`, then click **Grant admin consent**. `Sites.Selected` alone gives the app access to no site at all. The delegated permission is only for the next step.

Fourth, grant the app access to the one site. Run this once and sign in with the code it prints, as an admin of the site:

```bash
python main.py sharepoint-grant
```

The command gives the app write access to `SHAREPOINT_SITE` and does not save your sign-in. To check the setup later, for example on another PC, run `python main.py sharepoint-check`. It signs in as the app, finds the site and lists the archive folder without changing anything. After that you can remove the delegated `Sites.FullControl.All` permission from the app again. Archives go to the `Discord archives` folder of the site's documents (`ONEDRIVE_FOLDER` changes it). If an upload fails, the bot DMs the archive size instead and keeps the zip on the PC.

To upload an archive you already have and get its link, run the command below. It reads the channel from the zip and uses the same name the bot uses, so `/archive` finds the file later.

```bash
python main.py upload ../exports/archive.zip
```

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

Then open <http://localhost:8000>. To see the demo archive with fake data from `tools/fake_export.py`, open <http://localhost:8000/?archive=demo/demo.zip>.

## Share the archive

The site does not include the zip, so you have to upload it somewhere else. GitHub Releases on the same repository is free, public and takes files up to 2 GB. Google Drive, Mega and Yandex Disk work as well. Members download the zip and open it on the site. If you share the 8 MB pieces the bot sent, members need to download all of them and select them together.

An archive under 100 MB fits in the repository, because GitHub limits single files to 100 MB. Put it in `viewer/`, for example as `viewer/muzei.zip`, and share `https://<site>/?archive=muzei.zip`. That link opens the archive at once, with no download step. `?archive=` also accepts a full URL, but only from hosts that allow downloads from other sites.

## Test without Discord

```bash
exporter/.venv/Scripts/python tools/fake_export.py     # Linux/macOS: exporter/.venv/bin/python
```

The script builds a fake server with one category. The category has a text channel with threads, a forum with tagged posts, an announcement channel and a channel the bot cannot read. The script runs the real exporter against that server and writes a zip to `samples/`. The viewer's demo archive is a copy of that zip.
