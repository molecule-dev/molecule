"""Wire helpers shared by hosted video generation bonds."""

import asyncio
import base64
import binascii
import math
import os
import re
from collections.abc import Mapping
from typing import Any
from urllib.parse import quote, urlsplit

import httpx

from molecule_api.bonds.json_http import VendorError
from molecule_api.http import ApiError


class VideoVendorError(VendorError):
    def __init__(self, message: str, status: int, *, vendor_code: str | None = None):
        code = "INVALID_REQUEST" if status == 400 else "UPSTREAM_ERROR"
        super().__init__(code, message, status, vendor_code=vendor_code)


class VideoHttp:
    def __init__(
        self,
        *,
        vendor: str,
        key_variable: str,
        base_variable: str,
        default_base: str,
        error: type[VideoVendorError],
        api_key: str | None,
        base_url: str | None,
        timeout: float,
        transport: httpx.AsyncBaseTransport | None,
    ) -> None:
        self.vendor = vendor
        self.key_variable = key_variable
        self.base_variable = base_variable
        self.default_base = default_base
        self.error = error
        self.api_key = api_key
        self.base_url = base_url
        self.timeout = timeout
        self.transport = transport

    def config(self) -> tuple[str, str]:
        key = (
            self.api_key
            if self.api_key is not None
            else os.getenv(self.key_variable, "")
        )
        if not key.strip():
            raise ApiError(
                503, "config.notConfigured", f"{self.key_variable} is not set"
            )
        base = (
            (
                self.base_url
                if self.base_url is not None
                else os.getenv(self.base_variable, self.default_base)
            )
            .strip()
            .rstrip("/")
        )
        if not http_url(base, allow_query=False):
            raise self.error(f"Set {self.base_variable} to an HTTP(S) base URL", 400)
        return base, key.strip()

    async def request(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        *,
        body: Mapping[str, Any] | None = None,
        content: bytes | None = None,
    ) -> httpx.Response:
        try:
            async with (
                asyncio.timeout(self.timeout),
                httpx.AsyncClient(
                    timeout=self.timeout,
                    follow_redirects=False,
                    transport=self.transport,
                ) as client,
            ):
                return await client.request(
                    method, url, headers=headers, json=body, content=content
                )
        except (httpx.HTTPError, TimeoutError, ValueError):
            raise self.error(f"{self.vendor} request failed", 0) from None

    async def json(
        self,
        config: tuple[str, str],
        method: str,
        path: str,
        body: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        base, key = config
        response = await self.request(
            method, base + path, {"Authorization": f"Bearer {key}"}, body=body
        )
        if not response.is_success:
            raise self.error(
                f"{self.vendor} returned HTTP {response.status_code}",
                response.status_code,
            )
        try:
            result = response.json()
        except ValueError:
            raise self.error(f"{self.vendor} returned invalid JSON", 502) from None
        if not isinstance(result, dict):
            raise self.error(f"{self.vendor} returned invalid JSON", 502)
        return result


def http_url(value: str, *, allow_query: bool = True) -> bool:
    try:
        parsed = urlsplit(value)
        return bool(
            parsed.scheme in {"http", "https"}
            and parsed.hostname
            and not parsed.username
            and not parsed.fragment
            and (allow_query or not parsed.query)
        )
    except ValueError:
        return False


def poll_path(value: object) -> str | None:
    if not isinstance(value, str) or re.search(r"[?#\x00-\x1f\x7f]", value):
        return None
    segments = value.split("/")
    if any(
        not segment or re.fullmatch(r"(?:\.|%2e){1,2}", segment, re.IGNORECASE)
        for segment in segments
    ):
        return None
    return "/".join(quote(segment, safe="") for segment in segments)


def rounded(value: float, label: str, error: type[VideoVendorError]) -> int:
    if not math.isfinite(value):
        raise error(f"{label} must be a finite number", 400)
    return math.floor(value + 0.5)


def image_bytes(image: bytes | str) -> tuple[bytes, str]:
    if isinstance(image, str):
        encoded = re.sub(r"^data:[^;,]+;base64,", "", image, flags=re.IGNORECASE)
        encoded = re.sub(r"\s+", "", encoded)
        try:
            image = base64.b64decode(
                encoded + "=" * (-len(encoded) % 4), altchars=b"-_", validate=True
            )
        except (ValueError, binascii.Error):
            raise ValueError("Image must be bytes, base64 or an image URL") from None
    if image.startswith(b"\xff\xd8\xff"):
        return image, "image/jpeg"
    if image.startswith(b"RIFF") and image[8:12] == b"WEBP":
        return image, "image/webp"
    return image, "image/png"
