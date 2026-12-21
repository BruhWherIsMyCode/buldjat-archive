"""Upload archives to a SharePoint site and make "anyone with the link" links.

The bot signs in as its own app registration (client secret, application
permission Sites.Selected), so files and links carry no person's name and the
app can reach only the one site it was granted. The grant itself is a one-time
step that an admin of the site makes with `python main.py sharepoint-grant`.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import logging
from pathlib import Path
from typing import Awaitable, Callable, Optional
from urllib.parse import quote, urlsplit

import aiohttp
import msal

log = logging.getLogger("sharepoint")

GRAPH = "https://graph.microsoft.com/v1.0"
# Upload sessions need chunks that are a multiple of 320 KiB, below 60 MiB.
CHUNK = 320 * 1024 * 32  # 10 MiB

Progress = Callable[[int, int], Awaitable[None]]


def site_path(site: str) -> str:
    """Turn "https://x.sharepoint.com/sites/archive" or "x.sharepoint.com/sites/archive"
    into the Graph form "x.sharepoint.com:/sites/archive"."""
    site = site.strip()
    if "://" not in site:
        site = "https://" + site.replace(":/", "/")
    parts = urlsplit(site)
    return f"{parts.netloc}:{parts.path.rstrip('/') or '/'}"


class AppAuth:
    """Tokens for the app itself (client credentials)."""

    def __init__(self, tenant_id: str, client_id: str, secret: str) -> None:
        self.app = msal.ConfidentialClientApplication(
            client_id, client_credential=secret, authority=f"https://login.microsoftonline.com/{tenant_id}",
        )

    def _token(self) -> str:
        result = self.app.acquire_token_for_client(scopes=["https://graph.microsoft.com/.default"])
        if "access_token" not in result:
            raise RuntimeError(f"App sign-in failed: {result.get('error_description', result)}")
        return result["access_token"]

    async def token(self) -> str:
        return await asyncio.to_thread(self._token)  # MSAL makes blocking HTTP calls


def admin_token(tenant_id: str, client_id: str, scopes: list[str]) -> str:
    """One-time interactive sign-in with a device code, for the grant step."""
    app = msal.PublicClientApplication(client_id, authority=f"https://login.microsoftonline.com/{tenant_id}")
    flow = app.initiate_device_flow(scopes=scopes)
    if "user_code" not in flow:
        raise RuntimeError(f"Could not start sign-in: {flow.get('error_description', flow)}")
    print(flow["message"], flush=True)
    result = app.acquire_token_by_device_flow(flow)
    if "access_token" not in result:
        raise RuntimeError(f"Sign-in failed: {result.get('error_description', result)}")
    return result["access_token"]


async def get_site_id(token: str, site: str, graph: str = GRAPH) -> str:
    async with aiohttp.ClientSession() as http:
        async with http.get(f"{graph}/sites/{site_path(site)}", headers={"Authorization": f"Bearer {token}"}) as r:
            if r.status != 200:
                raise RuntimeError(f"Site {site}: HTTP {r.status} {await r.text()}")
            return (await r.json())["id"]


async def grant_write(token: str, site_id: str, client_id: str, name: str, graph: str = GRAPH) -> dict:
    """Give the app write access to this one site (needs Sites.FullControl.All)."""
    body = {"roles": ["write"], "grantedToIdentities": [{"application": {"id": client_id, "displayName": name}}]}
    async with aiohttp.ClientSession() as http:
        async with http.post(f"{graph}/sites/{site_id}/permissions",
                             headers={"Authorization": f"Bearer {token}"}, json=body) as r:
            if r.status not in (200, 201):
                raise RuntimeError(f"Grant failed: HTTP {r.status} {await r.text()}")
            return await r.json()


class SiteDrive:
    """The document library of one SharePoint site."""

    def __init__(self, auth: AppAuth, site: str, folder: str = "Discord archives", graph: str = GRAPH) -> None:
        self.auth = auth
        self.site = site
        self.folder = folder.strip("/")
        self.graph = graph
        self._drive: Optional[str] = None

    async def _headers(self) -> dict:
        return {"Authorization": f"Bearer {await self.auth.token()}"}

    async def drive(self) -> str:
        """Graph path of the site's default document library."""
        if self._drive is None:
            site_id = await get_site_id(await self.auth.token(), self.site, self.graph)
            self._drive = f"{self.graph}/sites/{site_id}/drive"
        return self._drive

    async def find(self, name: str) -> Optional[dict]:
        """The file called `name` in the archive folder, or None."""
        async with aiohttp.ClientSession() as http:
            async with http.get(f"{await self.drive()}/root:/{quote(f'{self.folder}/{name}')}",
                                headers=await self._headers()) as r:
                if r.status == 404:
                    return None
                if r.status != 200:
                    raise RuntimeError(f"find: HTTP {r.status} {await r.text()}")
                return await r.json()

    async def list_folder(self) -> Optional[list[dict]]:
        """Files in the archive folder, or None if the folder does not exist yet."""
        url = f"{await self.drive()}/root:/{quote(self.folder)}:/children?$select=name,size,lastModifiedDateTime&$top=200"
        async with aiohttp.ClientSession() as http:
            async with http.get(url, headers=await self._headers()) as r:
                if r.status == 404:
                    return None
                if r.status != 200:
                    raise RuntimeError(f"list: HTTP {r.status} {await r.text()}")
                return (await r.json()).get("value", [])

    async def upload(self, path: Path, progress: Optional[Progress] = None, name: Optional[str] = None) -> dict:
        """Upload a file of any size into the archive folder, replacing a file with the
        same name. Returns the Graph driveItem."""
        size = path.stat().st_size
        target = quote(f"{self.folder}/{name or path.name}")
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=30, sock_read=300)
        async with aiohttp.ClientSession(timeout=timeout) as http:
            async with http.post(
                f"{await self.drive()}/root:/{target}:/createUploadSession",
                headers=await self._headers(),
                json={"item": {"@microsoft.graph.conflictBehavior": "replace"}},
            ) as r:
                if r.status != 200:
                    raise RuntimeError(f"createUploadSession: HTTP {r.status} {await r.text()}")
                upload_url = (await r.json())["uploadUrl"]

            # The upload URL is pre-authorized: sending the bearer token to it is an error.
            item = None
            with open(path, "rb") as f:
                start = 0
                while start < size:
                    chunk = f.read(CHUNK)
                    end = start + len(chunk) - 1
                    item = await self._put_chunk(http, upload_url, chunk, start, end, size)
                    start = end + 1
                    if progress:
                        await progress(start, size)
            if item is None:
                raise RuntimeError("Upload finished without SharePoint confirming the file")
            return item

    async def _put_chunk(self, http: aiohttp.ClientSession, url: str, chunk: bytes, start: int, end: int,
                         size: int) -> Optional[dict]:
        headers = {"Content-Length": str(len(chunk)), "Content-Range": f"bytes {start}-{end}/{size}"}
        error = ""
        for attempt in range(6):
            try:
                async with http.put(url, data=chunk, headers=headers) as r:
                    if r.status in (200, 201):  # last chunk: the file is complete
                        return await r.json()
                    if r.status == 202:  # chunk accepted, more to come
                        return None
                    error = f"HTTP {r.status} {await r.text()}"
                    if r.status < 500 and r.status != 429:
                        break
                    await asyncio.sleep(float(r.headers.get("Retry-After", 2 ** attempt)))
            except (aiohttp.ClientError, asyncio.TimeoutError) as e:
                error = f"{type(e).__name__}: {e}"
                await asyncio.sleep(2 ** attempt)
        raise RuntimeError(f"Upload of bytes {start}-{end} failed: {error}")

    async def share_link(self, item_id: str, hours: Optional[float] = None) -> str:
        """Make a view-only link that works for anyone who has it, optionally expiring."""
        body: dict = {"type": "view", "scope": "anonymous"}
        if hours:
            expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=hours)
            body["expirationDateTime"] = expires.strftime("%Y-%m-%dT%H:%M:%SZ")
        async with aiohttp.ClientSession() as http:
            async with http.post(f"{await self.drive()}/items/{item_id}/createLink",
                                 headers=await self._headers(), json=body) as r:
                if r.status not in (200, 201):
                    raise RuntimeError(f"createLink: HTTP {r.status} {await r.text()}")
                return (await r.json())["link"]["webUrl"]

    async def upload_and_share(self, path: Path, hours: Optional[float] = None, progress: Optional[Progress] = None,
                               name: Optional[str] = None) -> str:
        item = await self.upload(path, progress, name)
        return await self.share_link(item["id"], hours)
