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
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(self._get, path, query), self._timeout
            )
        except TimeoutError:
            raise VendorError("UPSTREAM_ERROR", "Vendor request timed out.") from None

    def _get(self, path: str, query: Mapping[str, str]):
        url = f"{self._base_url}/{path.lstrip('/')}"
        if query:
            url += f"?{urlencode(query)}"
        request = Request(url, headers={"Accept": "application/json"})
        try:
            with self._transport.open(request, timeout=self._timeout) as response:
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
            return json.loads(content)
        except (UnicodeError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "Vendor returned invalid JSON."
            ) from None
