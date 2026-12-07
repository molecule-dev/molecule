"""A small, configurable JSON transport for vendor bonds."""

import asyncio
import json
import math
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from http.client import HTTPException
from re import Pattern
from types import MappingProxyType
from typing import Literal
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class VendorError(Exception):
    """A normalized failure that excludes raw credentials and response bodies."""

    def __init__(
        self,
        code: str,
        message: str,
        status: int | None = None,
        *,
        retry_after_seconds: int | None = None,
        vendor_code: str | None = None,
        retryable: bool = True,
    ):
        super().__init__(message)
        self.code = code
        self.status = status
        self.retry_after_seconds = retry_after_seconds
        self.vendor_code = vendor_code
        self.retryable = retryable


def _retry_after(
    value: str | None, numeric_rounding: Callable[[float], int] = math.ceil
) -> int | None:
    if not value or not value.strip():
        return None
    try:
        seconds = float(value)
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                date = date.replace(tzinfo=UTC)
            return max(0, math.ceil((date - datetime.now(UTC)).total_seconds()))
        except (ValueError, TypeError, OverflowError):
            return None
    return (
        numeric_rounding(seconds) if math.isfinite(seconds) and seconds >= 0 else None
    )


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # A redirect can forward an authenticated query or header to another host.
        return None


class JsonHttpClient:
    """Make bounded JSON requests without emitting query or auth data in errors."""

    def __init__(
        self,
        base_url: str,
        *,
        timeout: float = 10,
        rate_limits: frozenset[int] = frozenset({429}),
        max_bytes: int = 8_388_608,
        known_error_codes: frozenset[str] = frozenset(),
        error_code_fields: tuple[str, ...] = ("code",),
        rate_limit_body_matchers: Mapping[int, Pattern[bytes]] | None = None,
        numeric_retry_rounding: Callable[[float], int] = math.ceil,
    ) -> None:
        parsed = urlsplit(base_url)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.query
            or parsed.fragment
            or parsed.username
        ):
            raise ValueError(
                "An HTTP(S) base URL without credentials or a query is required"
            )
        self._base_url = base_url.rstrip("/")
        self._timeout = timeout
        self._rate_limits = rate_limits
        self._max_bytes = max_bytes
        self._known_error_codes = known_error_codes
        self._error_code_fields = error_code_fields
        self._rate_limit_body_matchers = dict(rate_limit_body_matchers or {})
        self._numeric_retry_rounding = numeric_retry_rounding
        self._transport = build_opener(_NoRedirect())

    async def get(
        self,
        path: str,
        query: Mapping[str, str] = MappingProxyType({}),
        *,
        headers: Mapping[str, str] = MappingProxyType({}),
    ):
        """Fetch JSON from a path on the configured service."""
        _, payload = await self.request("GET", path, query=query, headers=headers)
        return payload

    async def post(
        self,
        path: str,
        body: Mapping[str, object],
        headers: Mapping[str, str],
        *,
        query: Mapping[str, str] = MappingProxyType({}),
        read_response: bool = True,
    ):
        """Send a JSON payload and return its response status and body."""
        return await self.request(
            "POST",
            path,
            query=query,
            body=body,
            headers=headers,
            read_response=read_response,
        )

    async def request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, str] = MappingProxyType({}),
        body: object | None = None,
        headers: Mapping[str, str] = MappingProxyType({}),
        read_response: bool = True,
        ndjson: bool = False,
        response_format: Literal["json", "ndjson", "bytes"] | None = None,
    ):
        """Send a JSON request and return the upstream status and optional response object."""
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(
                    self._send,
                    method,
                    path,
                    query,
                    body,
                    headers,
                    read_response,
                    ndjson,
                    response_format or ("ndjson" if ndjson else "json"),
                ),
                self._timeout,
            )
        except TimeoutError:
            raise VendorError("UPSTREAM_ERROR", "Vendor request timed out.") from None

    def _send(
        self,
        method: str,
        path: str,
        query: Mapping[str, str],
        body: object | None,
        headers: Mapping[str, str],
        read_response: bool,
        ndjson: bool,
        response_format: Literal["json", "ndjson", "bytes"],
    ):
        url = f"{self._base_url}/{path.lstrip('/')}"
        if query:
            url += f"?{urlencode(query)}"
        data = None
        if ndjson:
            if not isinstance(body, list):
                raise TypeError("A newline-delimited JSON request requires a list")
            data = "".join(json.dumps(item) + "\n" for item in body).encode()
        elif body is not None:
            data = json.dumps(body).encode()
        outgoing = {"Accept": "application/json", **headers}
        if data is not None:
            outgoing["Content-Type"] = (
                (
                    "text/plain"
                    if response_format == "ndjson"
                    else "application/x-ndjson"
                )
                if ndjson
                else "application/json"
            )
        request = Request(url, data=data, headers=outgoing, method=method)
        try:
            with self._transport.open(request, timeout=self._timeout) as response:
                status = response.status
                if not read_response:
                    return status, None
                content = response.read(self._max_bytes + 1)
        except HTTPError as error:
            status = error.code
            retry_after = _retry_after(
                error.headers.get("Retry-After"), self._numeric_retry_rounding
            )
            matcher = self._rate_limit_body_matchers.get(status)
            body = b""
            if self._known_error_codes or matcher is not None:
                try:
                    body = error.read(8192)
                except (OSError, HTTPException):
                    # A remote error without readable details still has its HTTP status.
                    pass
            vendor_code = self._vendor_error_code(body)
            error.close()
            if status in self._rate_limits or (
                matcher is not None and matcher.search(body)
            ):
                raise VendorError(
                    "RATE_LIMITED",
                    f"Vendor rate limit (HTTP {status}).",
                    status,
                    retry_after_seconds=retry_after,
                    vendor_code=vendor_code,
                ) from None
            raise VendorError(
                "UPSTREAM_ERROR",
                f"Vendor request failed (HTTP {status}).",
                status,
                retry_after_seconds=retry_after,
                vendor_code=vendor_code,
            ) from None
        except (URLError, OSError):
            raise VendorError("UPSTREAM_ERROR", "Vendor connection failed.") from None
        if len(content) > self._max_bytes:
            raise VendorError(
                "UPSTREAM_ERROR", "Vendor JSON response exceeded the size limit."
            )
        try:
            if response_format == "bytes":
                return status, content
            if response_format == "ndjson":
                return status, [
                    json.loads(line) for line in content.splitlines() if line.strip()
                ]
            return status, json.loads(content) if content or method == "GET" else None
        except (UnicodeError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "Vendor returned invalid JSON.", retryable=False
            ) from None

    def _vendor_error_code(self, body: bytes) -> str | None:
        if not self._known_error_codes:
            return None
        try:
            payload = json.loads(body)
        except (ValueError, RecursionError):
            return None
        code = None
        if isinstance(payload, dict):
            code = next(
                (
                    payload[field]
                    for field in self._error_code_fields
                    if field in payload
                ),
                None,
            )
        if (
            code is None
            and isinstance(payload, dict)
            and isinstance(payload.get("error"), dict)
        ):
            nested = payload["error"]
            code = next(
                (
                    nested[field]
                    for field in (*self._error_code_fields, "type")
                    if field in nested
                ),
                None,
            )
        return (
            code if isinstance(code, str) and code in self._known_error_codes else None
        )
