"""Bounded HTTP delivery without logging embedded endpoint credentials."""

import asyncio
import json
from urllib.request import getproxies, proxy_bypass

import httpx

from molecule_api.notifications import NotificationResult


def encode_payload(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode()


class NotificationHttp:
    def __init__(self, url: str | None, timeout: float) -> None:
        self._url = url
        self._timeout = timeout
        self._transport: httpx.AsyncHTTPTransport | None = None

    async def post(
        self, name: str, body: bytes, headers: dict[str, str] | None = None
    ) -> NotificationResult:
        if not self._url:
            return {"success": False, "error": f"{name} URL not configured."}
        try:
            url = httpx.URL(self._url)
            if url.scheme not in {"http", "https"} or not url.host:
                return {
                    "success": False,
                    "error": f"{name} requires an absolute HTTP or HTTPS URL.",
                }
            if self._transport is None:
                proxies = getproxies()
                proxy = (
                    None
                    if proxy_bypass(url.netloc.decode())
                    else proxies.get(url.scheme, proxies.get("all"))
                )
                self._transport = httpx.AsyncHTTPTransport(proxy=proxy)
            request = httpx.Request(
                "POST",
                url,
                content=body,
                headers={"Content-Type": "application/json", **(headers or {})},
                extensions={"timeout": httpx.Timeout(self._timeout).as_dict()},
            )
            # Use the transport directly so HTTPX does not log the URL, which can carry a token.
            async with asyncio.timeout(self._timeout):
                response = await self._transport.handle_async_request(request)
                try:
                    status = response.status_code
                finally:
                    await response.aclose()
        except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, ValueError) as error:
            return {
                "success": False,
                "error": f"{name} request failed ({type(error).__name__}).",
            }
        if not 200 <= status < 300:
            return {"success": False, "error": f"{name} returned HTTP {status}"}
        return {"success": True}

    async def close(self) -> None:
        if self._transport is not None:
            await self._transport.aclose()
            self._transport = None
