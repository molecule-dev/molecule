"""Send HTTP requests without exposing secret URLs through client logging."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from contextvars import ContextVar
from urllib.request import getproxies, proxy_bypass

import httpx

_private_request = ContextVar("molecule_private_http_request", default=False)


def _show_transport_log(record: logging.LogRecord) -> bool:
    return not _private_request.get()


def encode_payload(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode()


class PrivateEndpoint:
    def __init__(self, timeout: float) -> None:
        self._timeout = timeout
        self._transports: dict[str | None, httpx.AsyncHTTPTransport] = {}
        # HTTPcore can include response headers and connection details in trace logs.
        for name in ("connection", "http11", "http2", "proxy", "socks"):
            logging.getLogger(f"httpcore.{name}").addFilter(_show_transport_log)

    async def post(
        self,
        url: str,
        body: bytes,
        headers: Mapping[str, str] | None = None,
        *,
        read_body: bool = True,
    ) -> httpx.Response:
        return await self.request(
            "POST",
            url,
            body,
            {"Content-Type": "application/json", **(headers or {})},
            read_body=read_body,
        )

    async def get(
        self,
        url: str,
        headers: Mapping[str, str] | None = None,
        *,
        read_body: bool = True,
    ) -> httpx.Response:
        return await self.request("GET", url, None, headers or {}, read_body=read_body)

    async def request(
        self,
        method: str,
        url: str,
        body: bytes | None,
        headers: Mapping[str, str],
        *,
        read_body: bool = True,
    ) -> httpx.Response:
        async with asyncio.timeout(self._timeout):
            async with self.stream(method, url, body, headers) as response:
                if read_body:
                    await response.aread()
                return response

    @asynccontextmanager
    async def stream(
        self,
        method: str,
        url: str,
        body: bytes | None,
        headers: Mapping[str, str],
    ) -> AsyncIterator[httpx.Response]:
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
            method,
            endpoint,
            content=body,
            headers=headers,
            extensions={"timeout": httpx.Timeout(self._timeout).as_dict()},
        )
        # A transport sends the request without HTTPX's URL-level INFO logging or redirects.
        context = _private_request.set(True)
        try:
            response = await transport.handle_async_request(request)
            try:
                yield response
            finally:
                await response.aclose()
        finally:
            _private_request.reset(context)

    async def close(self) -> None:
        transports = list(self._transports.values())
        self._transports.clear()
        await asyncio.gather(*(transport.aclose() for transport in transports))
