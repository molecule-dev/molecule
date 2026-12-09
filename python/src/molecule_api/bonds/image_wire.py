"""Common image response mapping and private HTTP uploads."""

import asyncio
import re
from base64 import b64decode
from collections.abc import Mapping, Sequence
from typing import Any

import httpx

from molecule_api.ai_image_generation import (
    GeneratedImage,
    ImageData,
    ImageGenerationError,
)
from molecule_api.bonds.json_http import _retry_after
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload

type Upload = tuple[str, tuple[str, bytes, str]]

_ERROR_CODE = re.compile(
    r"(?:[0-9]{1,12}|[A-Z][A-Z0-9_]{1,39}|[a-z]+(?:_[a-z0-9]+){1,5})\Z"
)


def public_error_code(value: object) -> str | None:
    if isinstance(value, str) or type(value) is int:
        code = str(value)
        if _ERROR_CODE.fullmatch(code):
            return code
    return None


def image_mime(data: bytes) -> str:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return "image/png"


def image_bytes(value: ImageData) -> bytes:
    if isinstance(value, bytes):
        return value
    try:
        compact = "".join(value.split())
        return b64decode(
            compact + "=" * (-len(compact) % 4), altchars=b"-_", validate=True
        )
    except ValueError:
        raise ValueError("Image data must be bytes or a base64 string") from None


def map_image(packet: object) -> GeneratedImage:
    if not isinstance(packet, Mapping):
        raise ImageGenerationError("The image provider returned an invalid image entry")
    image: GeneratedImage = {}
    if isinstance(url := packet.get("url"), str) and url:
        image["url"] = url
    if (
        isinstance(encoded := packet.get("b64_json", packet.get("base64")), str)
        and encoded
    ):
        image["base64"] = encoded
    if (
        isinstance(
            revised := packet.get("revised_prompt", packet.get("revisedPrompt")), str
        )
        and revised
    ):
        image["revisedPrompt"] = revised
    if isinstance(mime := packet.get("mimeType"), str) and mime:
        image["mimeType"] = mime
    if type(seed := packet.get("seed")) is int:
        image["seed"] = seed
    return image


class ImageEndpoint:
    def __init__(
        self,
        provider: str,
        base: str,
        *,
        headers: Mapping[str, str],
        timeout: float,
        retries: frozenset[int] = frozenset(),
        max_retries: int = 3,
    ) -> None:
        self._provider, self._base = provider, base.rstrip("/")
        self._headers, self._retries = headers, retries
        self._max_retries = max(0, max_retries)
        self._transport = PrivateEndpoint(timeout)

    async def json(
        self,
        path: str,
        payload: Mapping[str, object],
        *,
        headers: Mapping[str, str] | None = None,
    ) -> Mapping[str, Any]:
        return self.parse(
            await self.send(
                path,
                encode_payload(payload),
                {"Content-Type": "application/json", **(headers or {})},
            )
        )

    async def upload(
        self,
        path: str,
        data: Mapping[str, object],
        files: Sequence[Upload],
        *,
        headers: Mapping[str, str] | None = None,
    ) -> httpx.Response:
        fields = {name: str(value) for name, value in data.items() if value is not None}
        request = (
            httpx.Request(
                "POST",
                self._base + path,
                data=fields,
                files=list(files),
                headers=headers,
            )
            if files
            else httpx.Request(
                "POST",
                self._base + path,
                files=[(name, (None, value)) for name, value in fields.items()],
                headers=headers,
            )
        )
        return await self.send(path, request.read(), request.headers)

    def parse(self, response: httpx.Response) -> Mapping[str, Any]:
        try:
            raw = response.json()
        except ValueError:
            raise ImageGenerationError(
                f"{self._provider} returned invalid JSON", status=502
            ) from None
        if not isinstance(raw, Mapping):
            raise ImageGenerationError(
                f"{self._provider} returned an invalid image response", status=502
            )
        return raw

    async def send(
        self, path: str, body: bytes, headers: Mapping[str, str]
    ) -> httpx.Response:
        outgoing = {**self._headers, **headers}
        for attempt in range(self._max_retries + 1):
            try:
                response = await self._transport.request(
                    "POST", self._base + path, body, outgoing
                )
            except (TimeoutError, httpx.HTTPError, httpx.InvalidURL):
                raise ImageGenerationError(
                    f"{self._provider} image request failed", status=0
                ) from None
            if response.is_success:
                return response
            status = response.status_code
            if attempt == self._max_retries or status not in self._retries:
                code = None
                try:
                    packet = response.json()
                    if isinstance(packet, dict) and isinstance(
                        error := packet.get("error"), dict
                    ):
                        code = public_error_code(error.get("code", error.get("type")))
                except ValueError:
                    pass
                raise ImageGenerationError(
                    f"{self._provider} returned HTTP {status}", status=status, code=code
                )
            delay = _retry_after(response.headers.get("Retry-After"))
            await asyncio.sleep(
                min(delay, 60) if delay is not None else 2 ** min(attempt, 5)
            )
        raise AssertionError("All retry attempts must return or raise")

    async def close(self) -> None:
        await self._transport.close()
