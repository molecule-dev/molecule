"""Amadeus OAuth and authenticated HTTP with sanitized service errors."""

import asyncio
import json
import os
from collections.abc import Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from math import ceil, floor, isfinite
from time import monotonic
from typing import Self
from urllib.parse import urlencode, urlsplit

import httpx

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload

_TEST_URL = "https://test.api.amadeus.com"
_PRODUCTION_URL = "https://api.amadeus.com"
_TOKEN_PATH = "/v1/security/oauth2/token"
_MAX_BYTES = 8_388_608


class AmadeusError(VendorError):
    """Stable error code with optional HTTP status and retry delay."""


def object_fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def object_list(value: object) -> list[Mapping[str, object]]:
    return (
        [item for item in value if isinstance(item, Mapping)]
        if isinstance(value, list)
        else []
    )


def text(value: object, default: str = "") -> str:
    return value if isinstance(value, str) else default


def number(value: object) -> float | None:
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return None
    try:
        result = float(value)
    except (ValueError, OverflowError):
        return None
    return result if isfinite(result) else None


def _retry_after(value: str | None) -> int | None:
    if value is None or not value.strip():
        return None
    seconds = number(value)
    if seconds is not None and seconds >= 0:
        return floor(seconds)
    try:
        stamp = parsedate_to_datetime(value)
        stamp = stamp.replace(tzinfo=stamp.tzinfo or UTC)
        return max(0, ceil((stamp - datetime.now(UTC)).total_seconds()))
    except (ValueError, TypeError, OverflowError):
        return None


class AmadeusHttp:
    default_timeout_ms = 15_000
    token_failure_code = "TOKEN_MINT_FAILED"
    rate_limit_code = "UPSTREAM_ERROR"

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        base_url: str | None = None,
        use_production: bool | None = None,
        timeout_ms: float | None = None,
        token_skew_seconds: float = 30,
    ) -> None:
        timeout = self.default_timeout_ms if timeout_ms is None else timeout_ms
        if not isfinite(timeout) or timeout <= 0:
            raise ValueError("Amadeus timeout must be positive and finite.")
        if not isfinite(token_skew_seconds) or token_skew_seconds < 0:
            raise ValueError("Amadeus token skew must be finite and nonnegative.")
        production = (
            os.getenv("AMADEUS_USE_PRODUCTION") == "true"
            if use_production is None
            else use_production
        )
        endpoint = (
            base_url
            or os.getenv("AMADEUS_BASE_URL")
            or (_PRODUCTION_URL if production else _TEST_URL)
        )
        try:
            parsed = urlsplit(validate_services_url(endpoint))
            if parsed.username or parsed.password or parsed.query or parsed.fragment:
                raise ValueError("Endpoint contained a query, fragment, or credentials")
        except ValueError:
            raise ValueError(
                "AMADEUS_BASE_URL requires HTTPS or a private HTTP endpoint without credentials."
            ) from None
        self._base = endpoint.rstrip("/")
        self._endpoint = PrivateEndpoint(timeout / 1000)
        self._timeout = timeout / 1000
        self._client_id = client_id
        self._client_secret = client_secret
        self._skew = token_skew_seconds
        self._token: str | None = None
        self._expires_at = 0.0
        self._token_lock = asyncio.Lock()

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._endpoint.close()

    async def _send(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        body: bytes | None = None,
    ) -> Mapping[str, object]:
        code = self.token_failure_code if path == _TOKEN_PATH else "UPSTREAM_ERROR"
        try:
            async with (
                asyncio.timeout(self._timeout),
                self._endpoint.stream(
                    method, self._base + path, body, headers
                ) as response,
            ):
                if not response.is_success:
                    status = response.status_code
                    error_code = (
                        self.rate_limit_code
                        if status == 429
                        and (path != _TOKEN_PATH or code == "UPSTREAM_ERROR")
                        else code
                    )
                    raise AmadeusError(
                        error_code,
                        f"Amadeus request returned HTTP {status}.",
                        status,
                        retry_after_seconds=_retry_after(
                            response.headers.get("Retry-After")
                        ),
                    )
                content = bytearray()
                async for part in response.aiter_bytes():
                    if len(content) + len(part) > _MAX_BYTES:
                        raise AmadeusError(
                            code, "Amadeus response exceeded the size limit."
                        )
                    content.extend(part)
                raw = json.loads(content)
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            UnicodeError,
            ValueError,
            TimeoutError,
        ):
            raise AmadeusError(
                code,
                "Amadeus request returned an invalid response or could not complete.",
            ) from None
        if not isinstance(raw, Mapping) or raw.get("errors"):
            raise AmadeusError(
                code, "Amadeus rejected the request or returned an invalid response."
            )
        return raw

    async def _access_token(self) -> str:
        async with self._token_lock:
            now = monotonic()
            if self._token and now < self._expires_at:
                return self._token
            client = (
                self._client_id
                if self._client_id is not None
                else os.getenv("AMADEUS_CLIENT_ID")
            )
            secret = (
                self._client_secret
                if self._client_secret is not None
                else os.getenv("AMADEUS_CLIENT_SECRET")
            )
            if not client or not secret:
                raise AmadeusError(
                    "MISSING_CREDENTIALS",
                    "Configure AMADEUS_CLIENT_ID and AMADEUS_CLIENT_SECRET.",
                )
            payload = await self._send(
                "POST",
                _TOKEN_PATH,
                {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Accept": "application/json",
                },
                urlencode(
                    {
                        "grant_type": "client_credentials",
                        "client_id": client,
                        "client_secret": secret,
                    }
                ).encode(),
            )
            token = text(payload.get("access_token"))
            if not token:
                raise AmadeusError(
                    self.token_failure_code,
                    "Amadeus token response omitted the access token.",
                )
            lifetime = number(payload.get("expires_in")) or 0
            self._token = token
            self._expires_at = now + max(0, lifetime - self._skew)
            return token

    async def _request(
        self,
        path: str,
        *,
        params: Mapping[str, str] | None = None,
        body: object | None = None,
        token: str | None = None,
    ) -> Mapping[str, object]:
        headers = {
            "Accept": "application/json",
            "Authorization": "Bearer " + (token or await self._access_token()),
        }
        if body is not None:
            headers["Content-Type"] = "application/vnd.amadeus+json"
        url = f"{path}?{urlencode(params)}" if params else path
        return await self._send(
            "POST" if body is not None else "GET",
            url,
            headers,
            encode_payload(body) if body is not None else None,
        )
