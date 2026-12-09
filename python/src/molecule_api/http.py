"""Molecule HTTP error envelopes and common JSON normalization."""

import json
import re
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import datetime
from typing import TypedDict

from fastapi import Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ValidationError
from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.js_values import js_decimal_prefix

_UNDEFINED = object()
_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-XSS-Protection": "0",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": "frame-ancestors 'none'",
}


def apply_security_headers(headers: MutableHeaders, *, production: bool) -> None:
    """Apply the common Molecule server security headers."""
    for name, value in _SECURITY_HEADERS.items():
        headers.setdefault(name, value)
    if production:
        headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload"


class SecurityHeadersMiddleware:
    """Include the server security headers on every ASGI HTTP response."""

    def __init__(self, app: ASGIApp, *, production: bool = False) -> None:
        self.app = app
        self.production = production

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                apply_security_headers(MutableHeaders(scope=message), production=self.production)
            await send(message)

        await self.app(scope, receive, with_headers if scope["type"] == "http" else send)


def response_finished(message: Message, trailers: bool) -> bool:
    """Recognize an ASGI response's last body or trailers message."""
    return (
        message["type"] == "http.response.body"
        and not trailers
        and not message.get("more_body", False)
    ) or (
        message["type"] == "http.response.trailers"
        and not message.get("more_trailers", False)
    )


class ApiError(Exception):
    """An expected resource failure with a client-facing localization key."""

    def __init__(
        self,
        status: int,
        key: str,
        message: str,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.key = key
        self.headers = headers

    def response(self) -> JSONResponse:
        """Serialize the resource error envelope."""
        return JSONResponse(
            {"error": str(self), "errorKey": self.key},
            status_code=self.status,
            headers=self.headers,
        )


def private_error_response(error: ApiError) -> Response:
    """Sanitize credential headers while retaining the resource's own error body."""
    response = error.response()
    for name in ("Authorization", "Set-Cookie"):
        if name in response.headers:
            del response.headers[name]
    if "Content-Length" in response.headers and hasattr(response, "body"):
        response.headers["Content-Length"] = str(len(response.body))
    return response


class ResourceOperationFailure(RuntimeError):
    def __init__(self, key: str, message: str, headers: dict[str, str] | None) -> None:
        super().__init__(message)
        self.key = key
        self.headers = headers


@contextmanager
def resource_operation(
    key: str, message: str, *, headers: dict[str, str] | None = None
) -> Iterator[None]:
    """Keep operation-specific public errors on the sanitized exception path."""
    try:
        yield
    except ApiError as error:
        if headers:
            error.headers = {**headers, **(error.headers or {})}
        raise
    except Exception as error:
        raise ResourceOperationFailure(key, message, headers) from error


class _ResourceJSONResponse(JSONResponse):
    def render(self, content: object) -> bytes:
        """Escape unpaired UTF-16 units and emit valid UTF-8 JSON."""
        return json.dumps(
            content, ensure_ascii=False, allow_nan=False, separators=(",", ":")
        ).encode("utf-8", "backslashreplace")


def json_response(data: object, status: int = 200) -> JSONResponse:
    """Use the same UTC timestamp representation on every database provider."""
    return _ResourceJSONResponse(
        jsonable_encoder(
            data,
            custom_encoder={
                datetime: lambda value: value.isoformat(
                    timespec="milliseconds"
                ).replace("+00:00", "Z"),
            },
        ),
        status_code=status,
    )


def validation_input_type(value: object) -> str:
    if value is _UNDEFINED:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "object"


def _resource_validation_messages(
    model: type[BaseModel],
    payload: object,
    rejected_fields: set[str | int],
    *,
    count_code_points: bool,
) -> list[str]:
    """Describe simple public schema failures without echoing the request values."""
    if not isinstance(payload, dict):
        return [
            f": Invalid input: expected object, received {validation_input_type(payload)}"
        ]
    schema = model.model_json_schema()
    required = set(schema.get("required", []))
    result = []
    for field, property_schema in schema.get("properties", {}).items():
        if field not in payload and field not in required:
            continue
        value = payload.get(field, _UNDEFINED)
        variants = property_schema.get("anyOf", ())
        if variants:
            if (
                value is None
                and field not in rejected_fields
                and any(branch.get("type") == "null" for branch in variants)
            ):
                continue
            property_schema = next(
                (branch for branch in variants if branch.get("type") != "null"),
                property_schema,
            )
        expected = property_schema.get("type")
        if choices := property_schema.get("enum"):
            if value not in choices:
                values = "|".join(
                    json.dumps(choice, ensure_ascii=False) for choice in choices
                )
                result.append(f"{field}: Invalid option: expected one of {values}")
            continue
        observed = validation_input_type(value)
        if (
            expected in {"string", "boolean", "object", "array"}
            and expected != observed
        ):
            label = (
                "record"
                if expected == "object" and "additionalProperties" in property_schema
                else expected
            )
            result.append(
                f"{field}: Invalid input: expected {label}, received {observed}"
            )
            continue
        if expected == "string" and isinstance(value, str):
            length = (
                len(value)
                if count_code_points
                else len(value.encode("utf-16-le", errors="surrogatepass")) // 2
            )
            low, high = (
                property_schema.get("minLength", 0),
                property_schema.get("maxLength"),
            )
            if length < low:
                limit = f"exactly {low}" if low == high else f">={low}"
                result.append(
                    f"{field}: Too small: expected string to have {limit} characters"
                )
            if high is not None and length > high:
                limit = f"exactly {high}" if low == high else f"<={high}"
                result.append(
                    f"{field}: Too big: expected string to have {limit} characters"
                )
            if pattern := property_schema.get("pattern"):
                matches = (
                    re.fullmatch
                    if pattern.startswith("^") and pattern.endswith("$")
                    else re.search
                )
                if not matches(pattern, value):
                    result.append(
                        f"{field}: Invalid string: must match pattern /{pattern}/"
                    )
    return result


async def parse_resource_input[T: BaseModel](
    request: Request,
    model: type[T],
    *,
    validation_key: str,
    message: str,
    report_fields: bool | Callable[[object], list[str]] = False,
    empty_as_object: bool = False,
    count_code_points: bool = False,
) -> T:
    """Validate input after authentication and return its resource error envelope."""
    body = await request.body()
    if empty_as_object and (not body or body.strip() == b"null"):
        body = b"{}"
    try:
        return model.model_validate_json(body)
    except ValidationError as error:
        if report_fields:
            issues = error.errors(
                include_input=False, include_context=False, include_url=False
            )
            try:
                payload = json.loads(body)
                details = (
                    report_fields(payload)
                    if callable(report_fields)
                    else _resource_validation_messages(
                        model,
                        payload,
                        {issue["loc"][0] for issue in issues if issue["loc"]},
                        count_code_points=count_code_points,
                    )
                )
            except (ValueError, RecursionError):
                details = []
            if not details:
                details = [
                    f"{'.'.join(map(str, issue['loc']))}: {issue['msg']}"
                    for issue in issues
                ]
            message = ", ".join(details)
        raise ApiError(400, validation_key, message) from None


class ResourcePage(TypedDict):
    limit: int
    offset: int


def resource_pagination(
    request: Request,
    *,
    default_limit: int = 20,
    max_limit: int = 500,
    retain_offset: bool = False,
) -> ResourcePage:
    """Resolve bounded page coordinates used by the polymorphic resource routes."""
    query = request.query_params
    limit = js_decimal_prefix(",".join(query.getlist("limit"))) or default_limit
    offset = js_decimal_prefix(",".join(query.getlist("offset")))
    return {
        "limit": min(max_limit, max(1, limit)),
        "offset": offset if retain_offset else min(2**31 - 1, max(0, offset)),
    }
