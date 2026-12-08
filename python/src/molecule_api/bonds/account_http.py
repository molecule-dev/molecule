"""Bounded account API requests without logging credentials or response bodies."""

import asyncio
import json
from collections.abc import Awaitable, Callable, Mapping
from math import isfinite
from urllib.parse import quote, urlsplit

import httpx

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.private_endpoint import PrivateEndpoint


def object_data(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def as_text(value: object, default: str = "") -> str:
    return value if isinstance(value, str) else default


def path_segment(value: str) -> str:
    return value.replace(".", "%2E") if value in (".", "..") else quote(value, safe="")


class AccountHttp:
    def __init__(self, base_url: str, timeout_ms: float, vendor: str) -> None:
        if not isfinite(timeout_ms) or timeout_ms <= 0:
            raise ValueError(f"{vendor} timeout must be positive and finite.")
        try:
            endpoint = urlsplit(validate_services_url(base_url))
            if (
                endpoint.username
                or endpoint.password
                or endpoint.query
                or endpoint.fragment
            ):
                raise ValueError("Invalid provider URL.")
        except ValueError:
            raise ValueError(
                f"{vendor} API requires HTTPS or a private HTTP endpoint without credentials."
            ) from None
        self._url = base_url.rstrip("/")
        self._timeout = timeout_ms / 1000
        self._endpoint = PrivateEndpoint(self._timeout)
        self._vendor = vendor

    async def close(self) -> None:
        await self._endpoint.close()

    async def send(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        body: bytes | None = None,
        *,
        limit: int = 8_388_608,
        http_error: Callable[[httpx.Response], Awaitable[VendorError]] | None = None,
    ) -> bytes:
        try:
            async with (
                asyncio.timeout(self._timeout),
                self._endpoint.stream(
                    method, self._url + path, body, headers
                ) as response,
            ):
                if not response.is_success:
                    if http_error is not None:
                        raise await http_error(response)
                    raise VendorError(
                        "UPSTREAM_ERROR",
                        f"{self._vendor} request returned HTTP {response.status_code}.",
                        response.status_code,
                    )
                if limit == 0:
                    return b""
                content = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(content) + len(chunk) > limit:
                        raise VendorError(
                            "UPSTREAM_ERROR",
                            f"{self._vendor} response exceeded the size limit.",
                        )
                    content.extend(chunk)
                return bytes(content)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError):
            raise VendorError(
                "UPSTREAM_ERROR", f"{self._vendor} request could not complete."
            ) from None

    async def json(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        body: bytes | None = None,
        *,
        http_error: Callable[[httpx.Response], Awaitable[VendorError]] | None = None,
    ) -> Mapping[str, object]:
        raw = await self.send(method, path, headers, body, http_error=http_error)
        try:
            parsed = json.loads(raw)
        except (ValueError, RecursionError):
            parsed = None
        if not isinstance(parsed, Mapping):
            raise VendorError(
                "UPSTREAM_ERROR", f"{self._vendor} returned invalid JSON."
            )
        return parsed
