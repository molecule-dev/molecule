"""Bounded ASGI JSON and URL-encoded body parsing with raw byte retention."""

import json
import re
import zlib
from collections.abc import Sequence
from email.message import Message
from fnmatch import fnmatchcase
from math import isfinite
from urllib.parse import parse_qsl

from fastapi import Request
from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send
from starlette.types import Message as AsgiMessage

from molecule_api.body_parser import JsonParserOptions, MiddlewareFactory
from molecule_api.bonds.multipart_uploads import (
    UploadLifecycleMiddleware,
    receive_multipart,
)
from molecule_api.http import ApiError, json_response
from molecule_api.uploads import ReceiveUploadsOptions, UploadedFile, UploadProvider

_FORM_TYPE = "application/x-www-form-urlencoded"
_FORM_LIMIT = 2 * 1024 * 1024
_FIELD_LIMIT = 1024 * 1024
_FIELD_COUNT = 100


def _byte_limit(value: str | int) -> int:
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str) and (
        match := re.fullmatch(
            r"\s*([0-9]+(?:\.[0-9]+)?)\s*(b|kb|mb|gb)?\s*", value, re.IGNORECASE
        )
    ):
        units = {"b": 1, "kb": 1024, "mb": 1024**2, "gb": 1024**3}
        return int(float(match[1]) * units[(match[2] or "b").lower()])
    raise ValueError("Invalid body parser byte limit")


def _too_large() -> ApiError:
    return ApiError(
        413, "middleware.error.payloadTooLarge", "The request is too large."
    )


def _invalid_constant(_: str) -> None:
    raise ValueError("JSON does not support nonfinite values")


def _form(body: bytes, charset: str) -> dict[str, object]:
    try:
        pairs = parse_qsl(
            body.decode(charset),
            keep_blank_values=True,
            max_num_fields=_FIELD_COUNT,
            encoding=charset,
            errors="strict",
        )
    except ValueError as error:
        if str(error) == "Max number of fields exceeded":
            raise _too_large() from None
        raise
    result: dict[str, object] = {}
    for key, text in pairs:
        if (
            len(key.encode("utf-8")) > _FIELD_LIMIT
            or len(text.encode("utf-8")) > _FIELD_LIMIT
        ):
            raise _too_large()
        try:
            result[key] = json.loads(text, parse_constant=_invalid_constant)
        except ValueError:
            result[key] = text
    return result


def _charset(content_type: str, *, is_form: bool) -> str:
    message = Message()
    message["content-type"] = content_type
    charset = (message.get_content_charset() or "utf-8").lower()
    allowed = (
        {"utf-8", "utf8"}
        if is_form
        else {
            "utf-8",
            "utf8",
            "utf-16",
            "utf-16-le",
            "utf-16-be",
            "utf-32",
            "utf-32-le",
            "utf-32-be",
        }
    )
    if charset not in allowed:
        raise ApiError(
            415,
            "middleware.error.unsupportedMediaType",
            "Unsupported request character encoding.",
        )
    return "utf-8-sig" if charset in {"utf-8", "utf8"} else charset


async def _read(receive: Receive, limit: int) -> bytes | None:
    parts = bytearray()
    while True:
        message = await receive()
        if message["type"] == "http.disconnect":
            return None
        chunk = message.get("body", b"")
        if len(parts) + len(chunk) > limit:
            raise _too_large()
        parts.extend(chunk)
        if not message.get("more_body"):
            return bytes(parts)


def _inflate(body: bytes, encoding: str, limit: int) -> bytes:
    if encoding == "identity":
        return body
    if encoding not in {"gzip", "deflate"}:
        raise ApiError(
            415,
            "middleware.error.unsupportedMediaType",
            "Unsupported request content encoding.",
        )
    decoder = zlib.decompressobj(
        zlib.MAX_WBITS + 16 if encoding == "gzip" else zlib.MAX_WBITS
    )
    decoded = decoder.decompress(body, limit + 1)
    if len(decoded) > limit or decoder.unconsumed_tail:
        raise _too_large()
    if not decoder.eof or decoder.unused_data:
        raise ValueError("Invalid compressed request body")
    return decoded


def _replay(receive: Receive, body: bytes) -> Receive:
    pending = True

    async def read() -> AsgiMessage:
        nonlocal pending
        if pending:
            pending = False
            return {"type": "http.request", "body": body, "more_body": False}
        return await receive()

    return read


def _normalize_headers(
    headers: Sequence[tuple[bytes, bytes]], body: bytes
) -> list[tuple[bytes, bytes]]:
    return [
        *(
            (key, value)
            for key, value in headers
            if key not in {b"content-encoding", b"content-length"}
        ),
        (b"content-length", str(len(body)).encode("ascii")),
    ]


class _ParserMiddleware:
    def __init__(
        self,
        app: ASGIApp,
        options: JsonParserOptions,
        *,
        forms: bool,
    ) -> None:
        self.app = app
        self.limit = _byte_limit(options.limit)
        self.strict = options.strict
        self.types = options.types
        self.forms = forms

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        content_type = headers.get("content-type", "")
        media = content_type.partition(";")[0].strip().lower()
        is_form = self.forms and media == _FORM_TYPE
        state = scope.setdefault("state", {})
        if media.startswith("multipart/") or (
            not is_form
            and not any(fnmatchcase(media, pattern) for pattern in self.types)
        ):
            state.setdefault("body", {})
            await self.app(scope, receive, send)
            return
        try:
            limit = _FORM_LIMIT if is_form else self.limit
            length = headers.get("content-length")
            if length is not None and int(length) > limit:
                raise _too_large()
            raw = await _read(receive, limit)
            if raw is None:
                return
            encoding = headers.get("content-encoding", "identity").strip().lower()
            body = _inflate(raw, encoding, limit)
            charset = _charset(content_type, is_form=is_form)
            if is_form:
                state["body"] = _form(body, charset)
            elif body:
                parsed = json.loads(
                    body.decode(charset), parse_constant=_invalid_constant
                )
                if self.strict and not isinstance(parsed, dict | list):
                    raise ValueError("JSON body must be an object or an array")
                state["body"] = parsed
                state["raw_body"] = body
            else:
                state["body"] = {}
        except ApiError as error:
            await error.response()(scope, receive, send)
            return
        except (UnicodeError, ValueError, zlib.error, RecursionError):
            error = ApiError(400, "middleware.error.badRequest", "Bad request.")
            await error.response()(scope, receive, send)
            return
        if encoding != "identity":
            scope = {**scope, "headers": _normalize_headers(scope["headers"], body)}
        await self.app(scope, _replay(receive, body), send)


class AsgiBodyParser:
    """Provide Express-compatible JSON and form parsing at the ASGI boundary."""

    def wrap(self, app: ASGIApp) -> ASGIApp:
        """Parse JSON up to 2 MiB and bounded URL-encoded forms by default."""
        return _ParserMiddleware(
            UploadLifecycleMiddleware(app), JsonParserOptions(limit="2mb"), forms=True
        )

    async def receive(
        self, request: Request, options: ReceiveUploadsOptions, storage: UploadProvider
    ) -> list[UploadedFile]:
        """Store a multipart form for a route that explicitly receives files."""
        return await receive_multipart(request, options, storage)

    def create_json_parser(
        self, options: JsonParserOptions | None = None
    ) -> MiddlewareFactory:
        """Create JSON-only middleware with configurable options."""

        def middleware(app: ASGIApp) -> ASGIApp:
            return _ParserMiddleware(app, options or JsonParserOptions(), forms=False)

        return middleware


def _hono_byte_limit(value: str | int) -> int:
    match = re.fullmatch(r"([0-9.]+)\s*(b|kb|mb|gb)?", str(value), re.IGNORECASE)
    if match is not None:
        units = {"b": 1, "kb": 1024, "mb": 1024**2, "gb": 1024**3}
        try:
            size = float(match[1]) * units[(match[2] or "b").lower()]
        except ValueError:
            size = 0
        if isfinite(size) and 1 <= size < 2**53:
            return int(size)
    raise ValueError("Invalid request body limit.")


def _hono_media_matches(media: str, offered: str) -> bool:
    offered = offered.lower()
    family, _, subtype = offered.partition("/")
    actual_family, _, actual_subtype = media.partition("/")
    if not (family and subtype and actual_family and actual_subtype):
        return media == offered
    return family in ("*", actual_family) and (
        actual_subtype.endswith(subtype[1:])
        if subtype.startswith("*+")
        else subtype in ("*", actual_subtype)
    )


def _hono_parse_form(text: str) -> dict[str, object]:
    result: dict[str, object] = {}
    for index, match in enumerate(re.finditer(r"[^&]+", text.removeprefix("?"))):
        if index >= _FIELD_COUNT:
            raise _too_large()
        for key, value in parse_qsl(match[0], keep_blank_values=True):
            if len(value.encode()) > _FIELD_LIMIT:
                raise _too_large()
            try:
                result[key] = json.loads(value, parse_constant=_invalid_constant)
            except (ValueError, RecursionError):
                result[key] = value
    return result


class _HonoParserMiddleware:
    def __init__(
        self, app: ASGIApp, options: JsonParserOptions, limit: int, *, forms: bool
    ) -> None:
        self.app = app
        self.options = options
        self.limit = limit
        self.forms = forms

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        media = headers.get("content-type", "").partition(";")[0].strip().lower()
        is_form = self.forms and media == _FORM_TYPE
        state = scope.setdefault("state", {})
        if "body" in state or (
            not is_form
            and not any(
                _hono_media_matches(media, offered) for offered in self.options.types
            )
        ):
            state.setdefault("body", {})
            await self.app(scope, receive, send)
            return
        try:
            try:
                length = float(headers.get("content-length", "0"))
            except ValueError:
                length = 0
            if length > self.limit:
                raise _too_large()
            raw = await _read(receive, self.limit)
            if raw is None:
                return
            text = raw.decode("utf-8-sig", errors="replace")
            if is_form:
                state["body"] = _hono_parse_form(text)
            elif text:
                if self.options.strict and not text.lstrip(" \t\r\n").startswith(
                    ("{", "[")
                ):
                    raise ValueError("JSON body must contain an object or array.")
                state["body"] = json.loads(text, parse_constant=_invalid_constant)
                if self.forms:
                    state["raw_body"] = raw
            else:
                state["body"] = {}
        except (ApiError, ValueError, RecursionError) as error:
            if not is_form:
                response = json_response({"error": "Internal Server Error"}, status=500)
            elif isinstance(error, ApiError):
                response = error.response()
            else:
                response = ApiError(
                    400, "middleware.error.badRequest", "Bad request."
                ).response()
            await response(scope, receive, send)
            return
        await self.app(scope, _replay(receive, raw), send)


class HonoBodyParser(AsgiBodyParser):
    """Parse the portable bond's Fetch JSON and form contract in ASGI."""

    def wrap(self, app: ASGIApp) -> ASGIApp:
        return _HonoParserMiddleware(
            UploadLifecycleMiddleware(app),
            JsonParserOptions(limit="2mb"),
            _FORM_LIMIT,
            forms=True,
        )

    def create_json_parser(
        self, options: JsonParserOptions | None = None
    ) -> MiddlewareFactory:
        settings = options or JsonParserOptions()
        limit = _hono_byte_limit(settings.limit)
        return lambda app: _HonoParserMiddleware(app, settings, limit, forms=False)
