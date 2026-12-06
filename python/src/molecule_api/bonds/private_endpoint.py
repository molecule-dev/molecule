"""Send HTTP requests without exposing secret URLs through client logging."""

import asyncio
import json
from collections.abc import Mapping
from urllib.request import getproxies, proxy_bypass

import httpx


def encode_payload(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode()


class PrivateEndpoint:
    def __init__(self, timeout: float) -> None:
        self._timeout = timeout
        self._transports: dict[str | None, httpx.AsyncHTTPTransport] = {}

    async def post(
        self,
        url: str,
        body: bytes,
        headers: Mapping[str, str] | None = None,
        *,
        read_body: bool = True,
    ) -> httpx.Response:
        endpoint = httpx.URL(url)
        if endpoint.scheme not in {"http", "https"} or not endpoint.host:
            raise httpx.InvalidURL("Use an absolute HTTP or HTTPS URL.")
        proxies = getproxies()
        proxy = (
            None
            if proxy_bypass(endpoint.netloc.decode())
            else proxies.get(endpoint.scheme, proxies.get("all"))
        )
        transport = self._transports.get(proxy)
        if transport is None:
            transport = httpx.AsyncHTTPTransport(proxy=proxy)
            self._transports[proxy] = transport
        request = httpx.Request(
            "POST",
            endpoint,
            content=body,
            headers={"Content-Type": "application/json", **(headers or {})},
            extensions={"timeout": httpx.Timeout(self._timeout).as_dict()},
        )
        # A transport sends the request without HTTPX's URL-level INFO logging or redirects.
        async with asyncio.timeout(self._timeout):
            response = await transport.handle_async_request(request)
            try:
                if read_body:
                    await response.aread()
                return response
            finally:
                await response.aclose()

    async def close(self) -> None:
        transports = list(self._transports.values())
        self._transports.clear()
        await asyncio.gather(*(transport.aclose() for transport in transports))
