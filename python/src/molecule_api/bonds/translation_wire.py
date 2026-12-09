"""Shared transport, batching, and literal protection for translation APIs."""

import asyncio
import os
import re
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Literal
from xml.sax.saxutils import escape

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.config import parse_config_json
from molecule_api.http_client import HttpError, HttpRequestOptions, HttpResponse

type ProtectionStyle = Literal["deepl", "google", "amazon", "llm"]
type TranslationFetch = Callable[[str, HttpRequestOptions], Awaitable[HttpResponse]]

_TAGS = {
    "deepl": ("<x>", "</x>"),
    "google": ('<span translate="no">', "</span>"),
    "amazon": ("{{", "}}"),
    "llm": ("⟦", "⟧"),
}
_ENTITIES = {
    "amp": "&",
    "lt": "<",
    "gt": ">",
    "apos": "'",
    "quot": '"',
    "nbsp": "\u00a0",
}
_ENTITY = re.compile(r"&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);", re.IGNORECASE)


class TranslationRequestError(Exception):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


def char_count(text: str) -> int:
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def texts_of(text: str | Sequence[str]) -> Sequence[str]:
    return (text,) if isinstance(text, str) else text


def split_protected(text: str, tokens: Sequence[str]) -> tuple[list[str], list[str]]:
    literals = sorted(dict.fromkeys(filter(None, tokens)), key=len, reverse=True)
    parts = (
        re.split("(" + "|".join(map(re.escape, literals)) + ")", text)
        if literals
        else [text]
    )
    return parts[::2], parts[1::2]


def batches(
    texts: Sequence[str], *, count: int, chars: int | None = None
) -> Iterator[list[str]]:
    batch: list[str] = []
    size = 0
    for text in texts:
        length = char_count(text) if chars is not None else 0
        if len(batch) >= count or (
            batch and chars is not None and size + length > chars
        ):
            yield batch
            batch, size = [], 0
        batch.append(text)
        size += length
    if batch:
        yield batch


def _decode(value: str) -> str:
    def entity(match: re.Match[str]) -> str:
        code = match[1].lower()
        if not code.startswith("#"):
            return _ENTITIES.get(code, match[0])
        number, base = (code[2:], 16) if code.startswith("#x") else (code[1:], 10)
        try:
            return chr(int(number, base))
        except (ValueError, OverflowError):
            return match[0]

    return _ENTITY.sub(entity, value)


@dataclass(frozen=True)
class ProtectedText:
    masked: str
    originals: tuple[str, ...]
    pattern: re.Pattern[str]
    markup: bool
    offset: int
    keep_internal_spaces: bool

    def intact(self, translated: str) -> bool:
        actual = sorted(int(match[2]) for match in self.pattern.finditer(translated))
        return actual == list(range(self.offset, self.offset + len(self.originals)))

    def restore(self, translated: str) -> str:
        def restore_match(match: re.Match[str]) -> str:
            index = int(match[2]) - self.offset
            if 0 <= index < len(self.originals):
                padding = (
                    (match[1], match[3]) if self.keep_internal_spaces else ("", "")
                )
                return padding[0] + self.originals[index] + padding[1]
            return match[0]

        return self.pattern.sub(
            restore_match, translated if self.markup else _decode(translated)
        )


def protect_text(
    text: str, tokens: Sequence[str], style: ProtectionStyle, *, markup: bool
) -> ProtectedText:
    markup = markup or style in ("amazon", "llm")
    opening, closing = _TAGS[style]
    if style == "llm":
        pattern = re.compile(r"⟦()([0-9]{1,12})()⟧")
        offset = 0
    else:
        pattern = re.compile(
            re.escape(opening) + r"(\s*)([0-9]{1,12})(\s*)" + re.escape(closing)
        )
        offset = (
            max((int(match[2]) for match in pattern.finditer(text)), default=-1) + 1
        )
    pieces, originals = split_protected(text, tokens)
    if not markup:
        pieces = [escape(piece) for piece in pieces]
    segments = [pieces[0]]
    for index, piece in enumerate(pieces[1:], offset):
        segments.extend((f"{opening}{index}{closing}", piece))
    return ProtectedText(
        "".join(segments),
        tuple(originals),
        pattern,
        markup,
        offset,
        style not in ("amazon", "llm"),
    )


class TranslationHttp:
    def __init__(
        self,
        vendor: str,
        *,
        base_url: str,
        key: str | None,
        key_var: str,
        header: str,
        prefix: str = "",
        retries: int,
        retry_statuses: frozenset[int | None],
        timeout_ms: float,
        require_key: bool = True,
        retry_after_cap_seconds: int = 30,
        rate_limit_body_matchers: Mapping[int, re.Pattern[bytes]] | None = None,
        honor_retry_after: bool = True,
        fetch: TranslationFetch | None = None,
    ) -> None:
        self._vendor = vendor
        self._key_var = key_var
        self._key = key if key is not None else os.getenv(key_var)
        self._header = header
        self._prefix = prefix
        self._retries = retries
        self._retry_statuses = retry_statuses
        self._require_key = require_key
        self._retry_after_cap = retry_after_cap_seconds
        self._rate_limit_body_matchers = rate_limit_body_matchers or {}
        self._honor_retry_after = honor_retry_after
        self._fetch = fetch
        self._timeout_ms = timeout_ms
        try:
            self._base_url = (
                validate_services_url(base_url)
                if self._key or require_key
                else base_url
            ).rstrip("/")
            self._http = JsonHttpClient(
                self._base_url,
                timeout=timeout_ms / 1000,
                rate_limit_body_matchers=self._rate_limit_body_matchers,
            )
        except ValueError:
            raise ValueError(
                f"{vendor} translation requires an HTTPS or private HTTP endpoint."
            ) from None

    async def _fetch_json(
        self,
        fetch: TranslationFetch,
        method: Literal["GET", "POST"],
        path: str,
        body: object,
        query: Mapping[str, str],
        headers: dict[str, str],
    ) -> object:
        options: HttpRequestOptions = {
            "method": method,
            "headers": headers,
            "params": query,
            "timeout": self._timeout_ms,
            "redirect": "error",
            "responseType": "text",
        }
        if body is not None:
            options["headers"] = {"Content-Type": "application/json", **headers}
            options["body"] = body
        try:
            async with asyncio.timeout(self._timeout_ms / 1000):
                response = await fetch(f"{self._base_url}/{path.lstrip('/')}", options)
        except HttpError as error:
            status = error.response["status"] if error.response is not None else None
            raise VendorError(
                "UPSTREAM_ERROR",
                "Vendor request failed.",
                status,
                retryable=error.code != "INVALID_JSON",
            ) from None
        except Exception:  # noqa: BLE001 - a custom transport can raise its own network errors
            raise VendorError("UPSTREAM_ERROR", "Vendor request failed.") from None
        if not 200 <= (status := response["status"]) < 300:
            raise VendorError("UPSTREAM_ERROR", "Vendor request failed.", status)
        data = response["data"]
        try:
            return parse_config_json(data) if isinstance(data, str) else data
        except (ValueError, RecursionError):
            raise VendorError(
                "UPSTREAM_ERROR", "Vendor returned invalid JSON.", retryable=False
            ) from None

    async def request(
        self,
        method: Literal["GET", "POST"],
        path: str,
        *,
        body: object = None,
        query: Mapping[str, str] | None = None,
    ) -> object:
        if not self._key and self._require_key:
            raise TranslationRequestError(
                f"Set {self._key_var} to use {self._vendor} translation."
            )
        headers = {self._header: self._prefix + self._key} if self._key else {}
        for attempt in range(self._retries + 1):
            try:
                if self._fetch is not None:
                    return await self._fetch_json(
                        self._fetch, method, path, body, query or {}, headers
                    )
                _, result = await self._http.request(
                    method,
                    path,
                    query=query or {},
                    body=body,
                    headers=headers,
                )
                return result
            except VendorError as error:
                rate_limited = (
                    error.status in self._rate_limit_body_matchers
                    and error.code == "RATE_LIMITED"
                )
                if (
                    not error.retryable
                    or attempt == self._retries
                    or (error.status not in self._retry_statuses and not rate_limited)
                ):
                    status = (
                        f" (HTTP {error.status})" if error.status is not None else ""
                    )
                    raise TranslationRequestError(
                        f"{self._vendor} translation request failed{status}.",
                        error.status,
                    ) from None
                retry_after = (
                    error.retry_after_seconds if self._honor_retry_after else None
                )
                delay = (
                    min(retry_after, self._retry_after_cap)
                    if retry_after is not None
                    else min(2**attempt, 30)
                )
                await asyncio.sleep(delay)
        raise RuntimeError("The translation request completed without a response.")
