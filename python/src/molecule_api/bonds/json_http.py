"""A small, configurable JSON transport for vendor bonds."""

import asyncio
import json
from collections.abc import Mapping
from types import MappingProxyType
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class VendorError(Exception):
    """A normalized failure that excludes raw credentials and response bodies."""

    def __init__(self, code: str, message: str, status: int | None = None):
        super().__init__(message)
        self.code = code
        self.status = status


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # A redirect can forward an authenticated query or header to another host.
        return None


class JsonHttpClient:
    """Make bounded JSON GET requests without emitting query or auth data in errors."""

    def __init__(
        self,
        base_url: str,
        *,
        timeout: float = 10,
        rate_limits: frozenset[int] = frozenset({429}),
        max_bytes: int = 8_388_608,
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
        self._transport = build_opener(_NoRedirect())

    async def get(self, path: str, query: Mapping[str, str] = MappingProxyType({})):
        """Fetch JSON from a path on the configured service."""
        _, payload = await self._request("GET", path, query)
        return payload

    async def post(
        self, path: str, body: Mapping[str, object], headers: Mapping[str, str]
    ):
        """Send a JSON payload and return its response status and body."""
        return await self._request("POST", path, {}, body, headers)

    async def _request(
        self,
        method: str,
        path: str,
        query: Mapping[str, str],
        body: Mapping[str, object] | None = None,
        headers: Mapping[str, str] = MappingProxyType({}),
    ):
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(self._send, method, path, query, body, headers),
                self._timeout,
            )
        except TimeoutError:
            raise VendorError("UPSTREAM_ERROR", "Vendor request timed out.") from None

    def _send(
        self,
        method: str,
        path: str,
        query: Mapping[str, str],
        body: Mapping[str, object] | None,
        headers: Mapping[str, str],
    ):
        url = f"{self._base_url}/{path.lstrip('/')}"
        if query:
            url += f"?{urlencode(query)}"
        data = json.dumps(body).encode() if body is not None else None
        outgoing = {"Accept": "application/json", **headers}
        if data is not None:
            outgoing["Content-Type"] = "application/json"
        request = Request(url, data=data, headers=outgoing, method=method)
        try:
            with self._transport.open(request, timeout=self._timeout) as response:
                status = response.status
                content = response.read(self._max_bytes + 1)
        except HTTPError as error:
            status = error.code
            error.close()
            if status in self._rate_limits:
                raise VendorError(
                    "RATE_LIMITED", f"Vendor rate limit (HTTP {status}).", status
                ) from None
            raise VendorError(
                "UPSTREAM_ERROR", f"Vendor request failed (HTTP {status}).", status
            ) from None
        except (URLError, OSError):
            raise VendorError("UPSTREAM_ERROR", "Vendor connection failed.") from None
        if len(content) > self._max_bytes:
            raise VendorError(
                "UPSTREAM_ERROR", "Vendor JSON response exceeded the size limit."
            )
        try:
            return status, json.loads(content) if content or method == "GET" else None
        except (UnicodeError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "Vendor returned invalid JSON."
            ) from None
