"""Upload archives to a Microsoft 365 OneDrive and make an "anyone with the link" link.

The bot signs in as you (delegated Files.ReadWrite), so it can only touch your
own OneDrive. The first sign-in uses a device code shown in the console. MSAL
keeps the refresh token in .onedrive_token.json next to this file, which git
ignores.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import logging
from pathlib import Path
from typing import Awaitable, Callable, Optional
from urllib.parse import quote

import aiohttp
import msal

log = logging.getLogger("onedrive")

GRAPH = "https://graph.microsoft.com/v1.0"
SCOPES = ["Files.ReadWrite"]
# Upload sessions need chunks that are a multiple of 320 KiB, below 60 MiB.
CHUNK = 320 * 1024 * 32  # 10 MiB


class NotSignedIn(Exception):
    pass


class OneDrive:
    def __init__(self, tenant_id: str, client_id: str, cache_path: Path, folder: str = "Discord archives",
                 graph: str = GRAPH) -> None:
        self.cache_path = cache_path
        self.folder = folder.strip("/")
        self.graph = graph
        self.cache = msal.SerializableTokenCache()
        if cache_path.exists():
            self.cache.deserialize(cache_path.read_text(encoding="utf-8"))
        self.app = msal.PublicClientApplication(
            client_id, authority=f"https://login.microsoftonline.com/{tenant_id}", token_cache=self.cache,
        )

    # ------------------------------------------------------------ sign-in

    def _save(self) -> None:
        if self.cache.has_state_changed:
            self.cache_path.write_text(self.cache.serialize(), encoding="utf-8")

    def login(self) -> str:
        """Interactive sign-in with a device code. Returns the account name."""
        flow = self.app.initiate_device_flow(scopes=SCOPES)
        if "user_code" not in flow:
            raise RuntimeError(f"Could not start sign-in: {flow.get('error_description', flow)}")
        print(flow["message"], flush=True)
        result = self.app.acquire_token_by_device_flow(flow)
        if "access_token" not in result:
            raise RuntimeError(f"Sign-in failed: {result.get('error_description', result)}")
        self._save()
        return result.get("id_token_claims", {}).get("preferred_username", "?")

    def account(self) -> Optional[str]:
        accounts = self.app.get_accounts()
        return accounts[0]["username"] if accounts else None

    def _token(self) -> str:
        accounts = self.app.get_accounts()
        if not accounts:
            raise NotSignedIn("OneDrive is not signed in. Run: python main.py onedrive-login")
        result = self.app.acquire_token_silent(SCOPES, account=accounts[0])
        if not result or "access_token" not in result:
            raise NotSignedIn("The OneDrive sign-in expired. Run: python main.py onedrive-login")
        self._save()
        return result["access_token"]

    async def token(self) -> str:
        return await asyncio.to_thread(self._token)  # MSAL makes blocking HTTP calls

    # ------------------------------------------------------------ upload

    async def find(self, name: str) -> Optional[dict]:
        """The driveItem called `name` in the archive folder, or None."""
        async with aiohttp.ClientSession() as http:
            async with http.get(
                f"{self.graph}/me/drive/root:/{quote(f'{self.folder}/{name}')}",
                headers={"Authorization": f"Bearer {await self.token()}"},
            ) as r:
                if r.status == 404:
                    return None
                if r.status != 200:
                    raise RuntimeError(f"find: HTTP {r.status} {await r.text()}")
                return await r.json()

    async def upload(self, path: Path, progress: Optional[Callable[[int, int], Awaitable[None]]] = None,
                     name: Optional[str] = None) -> dict:
        """Upload a file of any size into the archive folder, replacing a file with the
        same name. Returns the Graph driveItem."""
        size = path.stat().st_size
        target = quote(f"{self.folder}/{name or path.name}")
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=30, sock_read=300)
        async with aiohttp.ClientSession(timeout=timeout) as http:
            headers = {"Authorization": f"Bearer {await self.token()}"}
            async with http.post(
                f"{self.graph}/me/drive/root:/{target}:/createUploadSession",
                headers=headers,
                json={"item": {"@microsoft.graph.conflictBehavior": "replace"}},
            ) as r:
                if r.status != 200:
                    raise RuntimeError(f"createUploadSession: HTTP {r.status} {await r.text()}")
                upload_url = (await r.json())["uploadUrl"]

            # The upload URL is pre-authorized: sending the bearer token to it is an error.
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
                raise RuntimeError("Upload finished without OneDrive confirming the file")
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

    # ------------------------------------------------------------ sharing

    async def share_link(self, item_id: str, hours: Optional[float] = None) -> str:
        """Make a view-only link that works for anyone who has it, optionally expiring."""
        body: dict = {"type": "view", "scope": "anonymous"}
        if hours:
            expires = dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=hours)
            body["expirationDateTime"] = expires.strftime("%Y-%m-%dT%H:%M:%SZ")
        async with aiohttp.ClientSession() as http:
            async with http.post(
                f"{self.graph}/me/drive/items/{item_id}/createLink",
                headers={"Authorization": f"Bearer {await self.token()}"},
                json=body,
            ) as r:
                if r.status not in (200, 201):
                    raise RuntimeError(f"createLink: HTTP {r.status} {await r.text()}")
                return (await r.json())["link"]["webUrl"]

    async def upload_and_share(self, path: Path, hours: Optional[float] = None,
                               progress: Optional[Callable[[int, int], Awaitable[None]]] = None,
                               name: Optional[str] = None) -> str:
        item = await self.upload(path, progress, name)
        return await self.share_link(item["id"], hours)
