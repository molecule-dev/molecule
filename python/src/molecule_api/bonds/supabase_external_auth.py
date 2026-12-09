"""Supabase Auth verification and separately scoped PostgREST connections."""

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal, TypedDict

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.external_auth import ExternalAuthUser
from molecule_api.secrets import SecretDefinition

_TABLE = re.compile(r"[A-Za-z_][A-Za-z_0-9]*\Z")
_HEADER = re.compile(r"^[\x21-\x7e]{1,16384}$")


class SupabaseSettings(TypedDict, total=False):
    url: str
    anonKey: str
    serviceRoleKey: str


@dataclass(frozen=True)
class SupabaseClient:
    """Use the selected project key without persisting or refreshing sessions."""

    _transport: JsonHttpClient = field(repr=False)
    _key: str = field(repr=False)

    def _headers(self, token: str | None) -> dict[str, str]:
        if token is not None and not _HEADER.fullmatch(token):
            raise ValueError("Invalid Supabase access token.")
        result = {"apikey": self._key}
        if token or not self._key.startswith(("sb_publishable_", "sb_secret_")):
            result["Authorization"] = "Bearer " + (token or self._key)
        return result

    async def get_user(self, token: str) -> ExternalAuthUser | None:
        if not token or not _HEADER.fullmatch(token):
            return None
        try:
            record = await self._transport.get(
                "auth/v1/user", headers=self._headers(token)
            )
        except VendorError:
            return None
        if (
            not isinstance(record, dict)
            or not isinstance(identifier := record.get("id"), str)
            or not identifier
        ):
            return None
        result: ExternalAuthUser = {"userId": identifier}
        if isinstance(email := record.get("email"), str):
            result["email"] = email
        return result

    async def request_table(
        self,
        table: str,
        *,
        method: Literal["GET", "POST", "PATCH", "DELETE"] = "GET",
        query: Mapping[str, str] | None = None,
        body: object | None = None,
        token: str | None = None,
        schema: str = "public",
    ) -> object:
        """Send a table request under ordinary PostgREST access controls."""
        if not _TABLE.fullmatch(table) or not _TABLE.fullmatch(schema):
            raise ValueError("A Supabase table and schema must be valid identifiers.")
        if method not in {"GET", "POST", "PATCH", "DELETE"}:
            raise ValueError("Unsupported PostgREST request method.")
        headers = self._headers(token)
        headers["Accept-Profile" if method == "GET" else "Content-Profile"] = schema
        if method != "GET":
            headers["Prefer"] = "return=representation"
        _, result = await self._transport.request(
            method, f"rest/v1/{table}", query=query or {}, body=body, headers=headers
        )
        return result


class SupabaseExternalAuth:
    """Verify Supabase sessions using the public project key."""

    secret_definitions = (
        SecretDefinition(
            "SUPABASE_URL", "Supabase project URL used by external authentication."
        ),
        SecretDefinition(
            "SUPABASE_ANON_KEY", "Supabase project anon or publishable key."
        ),
    )

    def __init__(
        self, settings: SupabaseSettings | None = None, *, timeout: float = 10
    ) -> None:
        self._settings: SupabaseSettings = (
            settings.copy() if settings is not None else {}
        )
        self._timeout = timeout
        self._anon: SupabaseClient | None = None
        self._service: SupabaseClient | None = None

    def configure_supabase(self, settings: SupabaseSettings) -> None:
        self._settings.update(settings)
        self._anon = self._service = None

    def reset_supabase(self) -> None:
        self._settings = {}
        self._anon = self._service = None

    @staticmethod
    def _value(configured: str | None, *env: str) -> str | None:
        if configured is not None:
            return configured
        return next((os.environ[key] for key in env if key in os.environ), None)

    def _url(self) -> str | None:
        return self._value(
            self._settings.get("url"), "SUPABASE_URL", "VITE_SUPABASE_URL"
        )

    def _service_key(self) -> str | None:
        return self._value(
            self._settings.get("serviceRoleKey"), "SUPABASE_SERVICE_ROLE_KEY"
        )

    def _client(self, url: str, key: str) -> SupabaseClient:
        if not _HEADER.fullmatch(key):
            raise ValueError("Invalid Supabase project key.")
        try:
            client = JsonHttpClient(validate_services_url(url), timeout=self._timeout)
        except ValueError:
            raise ValueError(
                "Supabase requires HTTPS or a private HTTP endpoint."
            ) from None
        return SupabaseClient(client, key)

    def get_anon_client(self) -> SupabaseClient:
        if self._anon is None:
            url = self._url()
            key = self._value(
                self._settings.get("anonKey"),
                "SUPABASE_ANON_KEY",
                "VITE_SUPABASE_ANON_KEY",
                "VITE_SUPABASE_PUBLISHABLE_KEY",
            )
            if not url or not key:
                missing = []
                if not url:
                    missing.append("SUPABASE_URL (or VITE_SUPABASE_URL)")
                if not key:
                    missing.append(
                        "SUPABASE_ANON_KEY (or VITE_SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY)"
                    )
                raise ValueError(
                    f"Supabase is not configured: missing {' and '.join(missing)}."
                )
            self._anon = self._client(url, key)
        return self._anon

    def has_service_role(self) -> bool:
        return bool(self._service_key())

    def get_service_client(self) -> SupabaseClient:
        if self._service is None:
            if not (key := self._service_key()):
                raise ValueError("SUPABASE_SERVICE_ROLE_KEY is not configured.")
            if not (url := self._url()):
                raise ValueError(
                    "SUPABASE_URL (or VITE_SUPABASE_URL) is not configured."
                )
            self._service = self._client(url, key)
        return self._service

    async def verify_user_token(self, token: str) -> ExternalAuthUser | None:
        if not token:
            return None
        return await self.get_anon_client().get_user(token)
