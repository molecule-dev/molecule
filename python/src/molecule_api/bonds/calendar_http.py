"""Shared calendar API calls, per-user token refresh, and event writes."""

import os
from collections.abc import Mapping
from math import isfinite
from time import time
from urllib.parse import quote, urlencode

import httpx

from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.calendar import (
    CalendarEvent,
    CalendarOperationResult,
    CalendarUserCredentials,
    EventUpdates,
)


class CalendarRequestError(Exception):
    def __init__(self, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


def object_fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def object_list(value: object) -> list[Mapping[str, object]]:
    return (
        [item for item in value if isinstance(item, Mapping)]
        if isinstance(value, list)
        else []
    )


def text_field(value: object, default: str = "") -> str:
    return value if isinstance(value, str) else default


def path_segment(value: str) -> str:
    return value.replace(".", "%2E") if value in (".", "..") else quote(value, safe="")


def operation_result[T](
    value: T, refreshed: CalendarUserCredentials | None
) -> CalendarOperationResult[T]:
    return (
        {"data": value}
        if refreshed is None
        else {"data": value, "credentials": refreshed}
    )


class CalendarHttp:
    vendor: str
    prefix: str
    calendar_path: str
    default_api_url: str
    default_token_url: str
    default_scope: str | None = None

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        api_base_url: str | None = None,
        token_url: str | None = None,
        timeout_ms: float = 15_000,
        scope: str | None = None,
    ) -> None:
        if not isfinite(timeout_ms) or timeout_ms <= 0:
            raise ValueError("The calendar timeout must be positive and finite.")
        self._client_id = client_id
        self._client_secret = client_secret
        self._scope = self.default_scope if scope is None else scope
        self._api = self._endpoint(
            api_base_url
            or os.getenv(f"{self.prefix}_CALENDAR_API_URL")
            or self.default_api_url
        ).rstrip("/")
        self._token = self._endpoint(
            token_url
            or os.getenv(f"{self.prefix}_CALENDAR_TOKEN_URL")
            or self.default_token_url
        )
        self._http = PrivateEndpoint(timeout_ms / 1000)

    def _endpoint(self, value: str) -> str:
        try:
            endpoint = httpx.URL(validate_services_url(value))
            if endpoint.userinfo or endpoint.fragment or endpoint.query:
                raise ValueError("Invalid calendar API endpoint")
        except (httpx.InvalidURL, ValueError):
            raise ValueError(
                f"Provide an HTTPS or private HTTP endpoint for {self.vendor} Calendar."
            ) from None
        return str(endpoint)

    async def close(self) -> None:
        await self._http.close()

    async def _send(
        self,
        method: str,
        url: str,
        action: str,
        headers: Mapping[str, str],
        body: bytes | None,
    ) -> Mapping[str, object]:
        try:
            response = await self._http.request(
                method, url, body, headers, read_body=method != "DELETE"
            )
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            TimeoutError,
            TypeError,
            ValueError,
        ) as error:
            raise CalendarRequestError(
                f"{self.vendor} Calendar {action} could not complete ({type(error).__name__})."
            ) from None
        if not response.is_success:
            raise CalendarRequestError(
                f"{self.vendor} Calendar {action} returned HTTP {response.status_code}.",
                status=response.status_code,
            )
        if method == "DELETE" or response.status_code == 204:
            return {}
        try:
            data = response.json()
        except ValueError:
            data = None
        if not isinstance(data, Mapping):
            raise CalendarRequestError(
                f"{self.vendor} Calendar {action} returned invalid JSON."
            )
        return data

    async def _refresh(
        self, credentials: CalendarUserCredentials
    ) -> CalendarUserCredentials:
        id_key = f"OAUTH_{self.prefix}_CLIENT_ID"
        secret_key = f"OAUTH_{self.prefix}_CLIENT_SECRET"
        client_id = (
            self._client_id if self._client_id is not None else os.getenv(id_key)
        )
        client_secret = (
            self._client_secret
            if self._client_secret is not None
            else os.getenv(secret_key)
        )
        if not client_id:
            raise CalendarRequestError(f"{self.vendor} Calendar is missing {id_key}.")
        if not client_secret:
            raise CalendarRequestError(
                f"{self.vendor} Calendar is missing {secret_key}."
            )
        if not credentials["refreshToken"]:
            raise CalendarRequestError(
                f"{self.vendor} Calendar requires the user's refresh token."
            )
        fields = {
            "grant_type": "refresh_token",
            "refresh_token": credentials["refreshToken"],
            "client_id": client_id,
            "client_secret": client_secret,
        }
        if self._scope:
            fields["scope"] = self._scope
        data = await self._send(
            "POST",
            self._token,
            "token refresh",
            {
                "Accept": "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            urlencode(fields).encode(),
        )
        access = text_field(data.get("access_token"))
        if not access:
            raise CalendarRequestError(
                f"{self.vendor} Calendar refresh returned no access token."
            )
        active: CalendarUserCredentials = {
            "accessToken": access,
            "refreshToken": text_field(data.get("refresh_token"))
            or credentials["refreshToken"],
        }
        lifetime = data.get("expires_in")
        if (
            isinstance(lifetime, (int, float))
            and not isinstance(lifetime, bool)
            and 0 <= lifetime < 1e12
        ):
            active["expiresAt"] = int(time() * 1000) + lifetime * 1000
        return active

    async def _call(
        self,
        method: str,
        path: str,
        credentials: CalendarUserCredentials,
        action: str,
        *,
        query: Mapping[str, str | int] | None = None,
        payload: Mapping[str, object] | None = None,
    ) -> tuple[Mapping[str, object], CalendarUserCredentials | None]:
        endpoint = httpx.URL(f"{self._api}/{path}", params=query)
        body = encode_payload(payload) if payload is not None else None
        headers = {"Accept": "application/json", "Content-Type": "application/json"}
        expires = credentials.get("expiresAt")
        refreshed = (
            await self._refresh(credentials)
            if expires is not None and expires <= time() * 1000
            else None
        )
        headers["Authorization"] = f"Bearer {(refreshed or credentials)['accessToken']}"
        try:
            return await self._send(
                method, str(endpoint), action, headers, body
            ), refreshed
        except CalendarRequestError as error:
            if error.status != 401 or refreshed is not None:
                raise
        refreshed = await self._refresh(credentials)
        headers["Authorization"] = f"Bearer {refreshed['accessToken']}"
        return await self._send(method, str(endpoint), action, headers, body), refreshed

    def _event_payload(
        self, event: CalendarEvent | EventUpdates
    ) -> Mapping[str, object]:
        raise NotImplementedError

    def _event_result(self, data: Mapping[str, object]) -> CalendarEvent:
        raise NotImplementedError

    def _events(self, calendar_id: str) -> str:
        return f"{self.calendar_path}/{path_segment(calendar_id)}/events"

    async def create_event(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        event: CalendarEvent,
    ) -> CalendarOperationResult[CalendarEvent]:
        raw, refreshed = await self._call(
            "POST",
            self._events(calendar_id),
            credentials,
            "create event",
            payload=self._event_payload(event),
        )
        return operation_result(self._event_result(raw), refreshed)

    async def update_event(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        event_id: str,
        updates: EventUpdates,
    ) -> CalendarOperationResult[CalendarEvent]:
        path = f"{self._events(calendar_id)}/{path_segment(event_id)}"
        raw, refreshed = await self._call(
            "PATCH",
            path,
            credentials,
            "update event",
            payload=self._event_payload(updates),
        )
        return operation_result(self._event_result(raw), refreshed)

    async def delete_event(
        self, credentials: CalendarUserCredentials, calendar_id: str, event_id: str
    ) -> CalendarOperationResult[None]:
        path = f"{self._events(calendar_id)}/{path_segment(event_id)}"
        _, refreshed = await self._call("DELETE", path, credentials, "delete event")
        return operation_result(None, refreshed)
