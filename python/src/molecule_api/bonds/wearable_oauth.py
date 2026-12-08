"""Shared token lifecycle for authorized wearable account connections."""

import asyncio
import os
import re
from base64 import b64encode, urlsafe_b64encode
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from math import isfinite
from secrets import token_bytes
from time import time_ns
from typing import Any, ClassVar, TypedDict, TypeGuard
from urllib.parse import quote, urlencode, urlsplit
from weakref import WeakValueDictionary

import httpx

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.wearable_store import DatabaseWearableStore
from molecule_api.wearable import UserConnection, WearableCredentialsStore

_TOKEN = re.compile(r"[\x21-\x7e]{1,16384}\Z")


def _endpoint(url: str) -> str:
    parsed = urlsplit(validate_services_url(url))
    if parsed.username is not None or parsed.query or parsed.fragment:
        raise ValueError(
            "Wearable service endpoints must not contain credentials or query parameters."
        )
    return url


class AuthorizeStart(TypedDict):
    url: str
    state: str


@dataclass(frozen=True)
class WearableEndpoints:
    api: str
    authorize: str
    token: str
    revoke: str


def base64_url_encode(data: bytes) -> str:
    return urlsafe_b64encode(data).decode("ascii").rstrip("=")


def object_list(payload: object) -> list[dict[str, Any]]:
    return (
        [item for item in payload if isinstance(item, dict)]
        if isinstance(payload, list)
        else []
    )


def utc_timestamp(value: str) -> datetime:
    result = datetime.fromisoformat(value)
    return result if result.tzinfo else result.replace(tzinfo=UTC)


def iso_utc(value: datetime) -> str:
    return (
        value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )


def is_metric(value: object) -> TypeGuard[float]:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and isfinite(value)
    )


def optional_metrics(
    raw: Mapping[str, Any], keys: Mapping[str, str]
) -> dict[str, float]:
    return {
        name: value for name, key in keys.items() if is_metric(value := raw.get(key))
    }


class WearableOAuth:
    provider_name: str
    _display_name: str
    _default: WearableEndpoints
    _scopes: tuple[str, ...]
    _revoke_field: str
    _confidential = True
    _resource_headers: ClassVar[Mapping[str, str]] = {}

    def __init__(
        self,
        credentials_store: WearableCredentialsStore,
        redirect_uri: str | Callable[[], str],
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        api_base_url: str | None = None,
        authorize_url: str | None = None,
        token_url: str | None = None,
        revoke_url: str | None = None,
        scopes: Sequence[str] | None = None,
        timeout_ms: float = 15_000,
        random_bytes: Callable[[int], bytes] = token_bytes,
        now: Callable[[], int] | None = None,
    ) -> None:
        if not redirect_uri or credentials_store is None:
            raise ValueError(
                f"{self._display_name} requires a redirect URI and credentials store."
            )
        self._credentials = credentials_store
        self._redirect_uri = redirect_uri
        self._id = client_id
        self._secret = client_secret
        self._scope = tuple(scopes) if scopes is not None else self._scopes
        self._timeout = timeout_ms / 1000
        self._random = random_bytes
        self._now = now or (lambda: time_ns() // 1_000_000)
        self._authorization = authorize_url or self._default.authorize
        try:
            self._token_url = _endpoint(token_url or self._default.token)
            self._revoke_url = _endpoint(revoke_url or self._default.revoke)
            self._api = JsonHttpClient(
                validate_services_url(api_base_url or self._default.api),
                timeout=self._timeout,
            )
        except ValueError:
            raise ValueError(
                f"{self._display_name} requires HTTPS or private HTTP endpoints."
            ) from None
        self._locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    def _lock(self, user_id: str) -> asyncio.Lock:
        if (lock := self._locks.get(user_id)) is None:
            lock = asyncio.Lock()
            self._locks[user_id] = lock
        return lock

    def _client_id(self) -> str:
        name = f"OAUTH_{self.provider_name.upper()}_CLIENT_ID"
        value = self._id if self._id is not None else os.getenv(name)
        if not value:
            raise ValueError(f"{self._display_name} requires {name}.")
        return value

    def _client_secret(self) -> str | None:
        name = f"OAUTH_{self.provider_name.upper()}_CLIENT_SECRET"
        value = self._secret if self._secret is not None else os.getenv(name)
        if not value and self._confidential:
            raise ValueError(f"{self._display_name} requires {name}.")
        return value

    def _redirect(self) -> str:
        uri = (
            self._redirect_uri() if callable(self._redirect_uri) else self._redirect_uri
        )
        if not uri:
            raise ValueError(
                f"{self._display_name} requires a registered OAuth redirect URI."
            )
        return uri

    async def start_application(self) -> None:
        if isinstance(self._credentials, DatabaseWearableStore):
            await self._credentials.migrate()

    def _authorize(self, state: str, **params: str) -> str:
        payload = {
            "client_id": self._client_id(),
            "response_type": "code",
            "redirect_uri": self._redirect(),
            "scope": " ".join(self._scope),
            "state": state,
            **params,
        }
        separator = "&" if "?" in self._authorization else "?"
        return self._authorization + separator + urlencode(payload, quote_via=quote)

    async def _form(
        self,
        endpoint: str,
        params: Mapping[str, str],
        operation: str,
        *,
        token_response: bool = True,
    ) -> dict[str, Any]:
        headers = {"Accept": "application/json"}
        payload = dict(params)
        client_id = self._client_id()
        if secret := self._client_secret():
            headers["Authorization"] = "Basic " + b64encode(
                f"{client_id}:{secret}".encode()
            ).decode("ascii")
        elif token_response:
            payload["client_id"] = client_id
        try:
            async with httpx.AsyncClient(
                timeout=self._timeout, follow_redirects=False
            ) as client:
                response = await client.post(endpoint, headers=headers, data=payload)
                if not response.is_success:
                    raise VendorError(
                        "UPSTREAM_ERROR",
                        f"{self._display_name} {operation} failed (HTTP {response.status_code}).",
                        response.status_code,
                    )
                if not token_response:
                    return {}
                result = response.json()
        except (httpx.HTTPError, ValueError, UnicodeError):
            raise VendorError(
                "UPSTREAM_ERROR", f"{self._display_name} {operation} failed."
            ) from None
        if not isinstance(result, dict) or not all(
            isinstance(result.get(k), str) and result[k]
            for k in ("access_token", "refresh_token")
        ):
            raise VendorError(
                "UPSTREAM_ERROR",
                f"{self._display_name} {operation} returned an invalid token response.",
            )
        return result

    def _rotated(
        self, connection: UserConnection, response: Mapping[str, Any]
    ) -> UserConnection:
        expires = response.get("expires_in")
        expiry = self._now() + int(expires * 1000) if is_metric(expires) else None
        scope = response.get("scope")
        return replace(
            connection,
            accessToken=response["access_token"],
            refreshToken=response["refresh_token"],
            expiresAt=expiry,
            scopes=tuple(scope.split())
            if isinstance(scope, str) and scope
            else connection.scopes,
        )

    async def _fetch_connection(self, user_id: str) -> UserConnection:
        try:
            connection = await self._credentials.read(user_id, self.provider_name)
        except Exception:  # noqa: BLE001 - caller-owned stores may include credentials in arbitrary errors.
            raise RuntimeError(
                f"{self._display_name} credentials could not be read."
            ) from None
        if connection is None:
            raise LookupError(f"{self._display_name} connection not found.")
        return connection

    async def _store(self, connection: UserConnection) -> None:
        try:
            await self._credentials.write(self.provider_name, connection)
        except Exception:  # noqa: BLE001 - caller-owned stores may include credentials in arbitrary errors.
            raise RuntimeError(
                f"{self._display_name} credentials could not be stored."
            ) from None

    async def _connect(
        self,
        user_id: str,
        code: str,
        *,
        account_id_field: str | None = None,
        **opts: str,
    ) -> UserConnection:
        async with self._lock(user_id):
            response = await self._form(
                self._token_url,
                {
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": self._redirect(),
                    **opts,
                },
                "connect",
            )
            account = (
                str(response.get(account_id_field) or "") if account_id_field else ""
            )
            connection = self._rotated(
                UserConnection(user_id, account, "", "", self._now()), response
            )
            await self._store(connection)
            return connection

    async def _refresh(self, connection: UserConnection) -> UserConnection:
        response = await self._form(
            self._token_url,
            {"grant_type": "refresh_token", "refresh_token": connection.refreshToken},
            "token refresh",
        )
        updated = self._rotated(connection, response)
        await self._store(updated)
        return updated

    async def refresh_connection(self, user_id: str) -> UserConnection:
        async with self._lock(user_id):
            return await self._refresh(await self._fetch_connection(user_id))

    async def disconnect(self, user_id: str) -> None:
        async with self._lock(user_id):
            try:
                record = await self._fetch_connection(user_id)
                await self._form(
                    self._revoke_url,
                    {self._revoke_field: record.accessToken},
                    "revocation",
                    token_response=False,
                )
            except (LookupError, RuntimeError, ValueError, VendorError):
                pass
            try:
                await self._credentials.remove(user_id, self.provider_name)
            except Exception:  # noqa: BLE001 - caller-owned stores may include credentials in arbitrary errors.
                raise RuntimeError(
                    f"{self._display_name} credentials could not be removed."
                ) from None

    async def _read_data(
        self, user_id: str, path: str, query: Mapping[str, str] | None = None
    ) -> dict[str, Any]:
        async def read_data(token: str) -> object:
            if not _TOKEN.fullmatch(token):
                raise VendorError(
                    "UPSTREAM_ERROR",
                    f"{self._display_name} stored access token is invalid.",
                )
            return await self._api.get(
                path,
                query or {},
                headers={**self._resource_headers, "Authorization": f"Bearer {token}"},
            )

        async with self._lock(user_id):
            connection = await self._fetch_connection(user_id)
            refreshed = (
                connection.expiresAt is not None and connection.expiresAt <= self._now()
            )
            if refreshed:
                connection = await self._refresh(connection)
            try:
                response = await read_data(connection.accessToken)
            except VendorError as error:
                if error.status != 401 or refreshed:
                    raise
                connection = await self._refresh(connection)
                response = await read_data(connection.accessToken)
        return response if isinstance(response, dict) else {}
