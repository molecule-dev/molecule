"""Direct webhook delivery with public-IP checks at the connection boundary."""

import asyncio
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager

import httpcore
import httpx

from molecule_api.bonds.public_network import PublicNetwork


class _PublicNetwork(PublicNetwork):
    address_error = "Webhook destination resolved to a non-public address."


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
