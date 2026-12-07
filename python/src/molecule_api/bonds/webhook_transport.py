"""Direct webhook delivery with public-IP checks at the connection boundary."""

import asyncio
import ipaddress
import socket
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager

import httpcore
import httpx

_TRANSLATION_PREFIXES = (
    ipaddress.IPv6Network("64:ff9b::/96"),
    ipaddress.IPv6Network("64:ff9b:1::/48"),
)


def _is_public(value: str) -> bool:
    address = ipaddress.ip_address(value)
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is not None:
            return _is_public(str(address.ipv4_mapped))
        if (
            address.scope_id
            or address.teredo
            or address.sixtofour
            or address.is_site_local
        ):
            return False
        if any(address in prefix for prefix in _TRANSLATION_PREFIXES):
            return False
    return address.is_global and not address.is_multicast and not address.is_reserved


class _PublicNetwork(httpcore.AnyIOBackend):
    async def connect_tcp(
        self, host, port, timeout=None, local_address=None, socket_options=None
    ):
        records = await asyncio.get_running_loop().getaddrinfo(
            host, port, type=socket.SOCK_STREAM
        )
        addresses = list(dict.fromkeys(record[4][0] for record in records))
        if not addresses or any(not _is_public(address) for address in addresses):
            raise ValueError("Webhook destination resolved to a non-public address.")
        for address in addresses:
            try:
                # Connect to the checked address, preserving the original origin for TLS and Host.
                return await super().connect_tcp(
                    address, port, timeout, local_address, socket_options
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout):
                continue
        raise httpcore.ConnectError("No checked address accepted the connection.")


class PublicWebhookTransport:
    """Send directly without redirects or environment proxy resolution."""

    def __init__(self) -> None:
        self._pool = httpcore.AsyncConnectionPool(network_backend=_PublicNetwork())

    @asynccontextmanager
    async def _post(
        self, url: str, body: bytes, headers: Mapping[str, str], timeout: float
    ) -> AsyncIterator[httpcore.Response]:
        destination = httpx.URL(url)
        if (
            destination.scheme not in {"http", "https"}
            or not destination.host
            or destination.userinfo
        ):
            raise ValueError(
                "Webhook destinations must be absolute HTTP or HTTPS URLs without credentials."
            )
        async with asyncio.timeout(timeout):
            async with self._pool.stream(
                "POST", str(destination), headers=headers, content=body
            ) as response:
                yield response

    async def post(
        self, url: str, body: bytes, headers: Mapping[str, str], timeout: float
    ) -> int:
        async with self._post(url, body, headers, timeout) as response:
            return response.status

    async def post_response(
        self, url: str, body: bytes, headers: Mapping[str, str], timeout: float
    ) -> httpx.Response:
        async with self._post(url, body, headers, timeout) as response:
            data = bytearray()
            async for chunk in response.aiter_stream():
                data.extend(chunk[: 65_536 - len(data)])
                if len(data) == 65_536:
                    break
            return httpx.Response(
                response.status, headers=response.headers, content=bytes(data)
            )

    async def close(self) -> None:
        await self._pool.aclose()
