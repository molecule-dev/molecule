"""Doppler and Molecule vault clients with authorization-aware secret caching."""

import logging
import os
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from time import monotonic
from urllib.parse import quote

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.secrets import SecretDefinition

logger = logging.getLogger(__name__)
_VAULT_URL = "https://api.molecule.dev/v1/vault"


class SecretsRequestError(Exception):
    """A credential-free error from a secret service."""


class SecretsAccessDenied(SecretsRequestError):
    """An explicit denial that makes both cached and environment values unsafe to serve."""


class _RemoteSecrets(ABC):
    name: str
    label: str
    token_name: str
    _use_environment: bool
    _fallback_level = logging.WARNING

    @abstractmethod
    async def _fetch(self, keys: Sequence[str]) -> dict[str, str | None]: ...

    @abstractmethod
    async def _probe(self) -> None: ...

    def __init__(
        self,
        token: str | None,
        base_url: str,
        cache_ttl_ms: float,
        *,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self._token = token if token is not None else os.getenv(self.token_name)
        try:
            self._http = JsonHttpClient(base_url, timeout=10)
        except ValueError:
            raise ValueError(
                f"{self.label} requires an HTTP(S) base URL without credentials."
            ) from None
        self._headers = {
            "Authorization": f"Bearer {self._token or ''}",
            "Content-Type": "application/json",
            **(headers or {}),
        }
        self._ttl = cache_ttl_ms / 1000
        self._generation = 0
        self._denial_generation = 0
        self._denied = False

    def _invalidate(self) -> None:
        self._generation += 1

    def _access_denied(self) -> SecretsAccessDenied:
        return SecretsAccessDenied(f"{self.label} denied access.")

    async def _request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, str] | None = None,
        body: object | None = None,
        read_response: bool = True,
    ) -> object:
        revision = self._denial_generation
        if not self._token:
            raise SecretsRequestError(f"Set {self.token_name} to use {self.label}.")
        try:
            _, result = await self._http.request(
                method,
                path,
                headers=self._headers,
                query=query or {},
                body=body,
                read_response=read_response,
            )
        except VendorError as error:
            if error.status in (401, 403):
                self._denied = True
                self._denial_generation += 1
                self._invalidate()
            if self._denied or revision != self._denial_generation:
                raise self._access_denied() from None
            message = (
                f"{self.label} answered HTTP {error.status}."
                if error.status is not None
                else f"{self.label} request failed."
            )
            raise SecretsRequestError(message) from None
        except (ValueError, UnicodeError):
            if self._denied or revision != self._denial_generation:
                raise self._access_denied() from None
            raise SecretsRequestError(
                f"{self.label} request could not be sent."
            ) from None
        if revision != self._denial_generation:
            raise self._access_denied()
        self._denied = False
        return result

    async def get(self, key: str) -> str | None:
        return (await self.get_many([key]))[key]

    async def get_many(self, keys: Sequence[str]) -> dict[str, str | None]:
        try:
            return await self._fetch(keys)
        except SecretsAccessDenied:
            raise
        except SecretsRequestError:
            if not self._use_environment:
                logger.error(
                    "%s lookup failed and environment fallback is disabled.", self.label
                )
                raise
            logger.log(
                self._fallback_level,
                "%s lookup failed; using environment variables.",
                self.label,
            )
            return {key: os.getenv(key) for key in keys}

    async def sync_to_env(self, keys: Sequence[str]) -> None:
        try:
            values = await self._fetch(keys)
        except SecretsRequestError:
            logger.warning("Failed to sync secrets from %s.", self.label)
            return
        for key, value in values.items():
            if value is not None:
                os.environ[key] = value

    async def is_available(self) -> bool:
        try:
            await self._probe()
        except SecretsRequestError:
            return False
        return True


class DopplerSecrets(_RemoteSecrets):
    """Read, cache, update, and sync secrets through the Doppler v3 API."""

    name = "doppler"
    label = "Doppler"
    token_name = "DOPPLER_TOKEN"
    _fallback_level = logging.ERROR
    secret_definitions = (
        SecretDefinition(
            "DOPPLER_TOKEN",
            "Doppler service token — Create a service token for your project config (Project → Access → Service Tokens).",
            help_url="https://dashboard.doppler.com/",
            example="dp.st....",
        ),
    )

    def __init__(
        self,
        token: str | None = None,
        *,
        project: str | None = None,
        config: str | None = None,
        cache_ttl_ms: float = 60000,
        fallback_to_env: bool | None = None,
        base_url: str = "https://api.doppler.com/v3",
    ) -> None:
        super().__init__(token, base_url, cache_ttl_ms)
        self._selection = {
            key: value
            for key, value in {"project": project, "config": config}.items()
            if value is not None
        }
        if fallback_to_env is None:
            fallback_to_env = os.getenv("DOPPLER_FALLBACK_TO_ENV", "").lower() not in {
                "false",
                "0",
                "no",
                "off",
            }
        self._use_environment = fallback_to_env
        self._cache: dict[str, str] | None = None
        self._cache_at = 0.0

    def _invalidate(self) -> None:
        super()._invalidate()
        self._cache = None

    async def _download(self, *, refresh: bool = False) -> dict[str, str]:
        if (
            not refresh
            and self._cache is not None
            and monotonic() - self._cache_at < self._ttl
        ):
            return self._cache
        revision = self._generation
        query = {
            "format": "json",
            **{key: value for key, value in self._selection.items() if value},
        }
        result = await self._request(
            "GET", "configs/config/secrets/download", query=query
        )
        if not isinstance(result, dict) or any(
            not isinstance(value, str) for value in result.values()
        ):
            raise SecretsRequestError("Doppler returned an invalid secret map.")
        if revision == self._generation:
            self._cache = result
            self._cache_at = monotonic()
        return result

    async def _fetch(self, keys: Sequence[str]) -> dict[str, str | None]:
        values = await self._download()
        return {key: values.get(key) for key in keys}

    async def _probe(self) -> None:
        await self._download(refresh=True)

    async def set(self, key: str, value: str) -> None:
        await self._request(
            "POST",
            "configs/config/secrets",
            body={**self._selection, "secrets": {key: value}},
            read_response=False,
        )
        self._invalidate()

    async def delete(self, key: str) -> None:
        await self.set(key, "")


class MoleculeVaultSecrets(_RemoteSecrets):
    """Retrieve scoped app secrets from the Molecule vault."""

    name = "molecule"
    label = "Molecule vault"
    token_name = "MOLECULE_VAULT_TOKEN"
    secret_definitions = (
        SecretDefinition(
            "MOLECULE_VAULT_TOKEN",
            "molecule.dev vault token Provisioned automatically in molecule.dev sandboxes.",
        ),
        SecretDefinition(
            "MOLECULE_APP_ID",
            "molecule.dev app ID Provisioned automatically in molecule.dev sandboxes.",
        ),
        SecretDefinition(
            "MOLECULE_VAULT_URL",
            "molecule.dev vault URL Provisioned automatically in molecule.dev sandboxes.",
            required=False,
            default=_VAULT_URL,
        ),
    )
    _use_environment = True

    def __init__(
        self,
        token: str | None = None,
        *,
        app_id: str | None = None,
        vault_url: str | None = None,
        cache_ttl_ms: float = 60000,
        stale_while_error: bool = True,
    ) -> None:
        selected_app = app_id if app_id is not None else os.getenv("MOLECULE_APP_ID")
        url = (
            vault_url
            if vault_url is not None
            else os.getenv("MOLECULE_VAULT_URL", _VAULT_URL)
        )
        headers = {"X-Molecule-App-Id": selected_app} if selected_app else {}
        super().__init__(token, url, cache_ttl_ms, headers=headers)
        self._stale = stale_while_error
        self._cache: dict[str, tuple[str | None, float]] = {}

    def _invalidate(self) -> None:
        super()._invalidate()
        self._cache.clear()

    async def _fetch(self, keys: Sequence[str]) -> dict[str, str | None]:
        if not keys:
            return {}
        now = monotonic()
        if all(
            key in self._cache and now - self._cache[key][1] < self._ttl for key in keys
        ):
            return {key: self._cache[key][0] for key in keys}
        revision = self._generation
        try:
            data = await self._request("GET", "secrets", query={"keys": ",".join(keys)})
            if not isinstance(data, dict):
                raise SecretsRequestError(
                    "Molecule vault returned an invalid secret map."
                )
            if any(key in data and not isinstance(data[key], str) for key in keys):
                raise SecretsRequestError(
                    "Molecule vault returned an invalid secret value."
                )
        except SecretsAccessDenied:
            raise
        except SecretsRequestError:
            if not self._stale or not any(key in self._cache for key in keys):
                raise
            logger.warning(
                "Molecule vault lookup failed; using the last cached values."
            )
            return {
                key: self._cache[key][0] if key in self._cache else os.getenv(key)
                for key in keys
            }
        resolved = {key: data.get(key) for key in keys}
        if revision == self._generation:
            for key, value in resolved.items():
                self._cache.pop(key, None)
                self._cache[key] = (value, now)
                if len(self._cache) > 1024:
                    del self._cache[next(iter(self._cache))]
        return resolved

    async def _probe(self) -> None:
        await self._request("GET", "secrets", read_response=False)

    async def set(self, key: str, value: str) -> None:
        await self._update("PUT", key, {"value": value})

    async def delete(self, key: str) -> None:
        await self._update("DELETE", key)

    async def _update(self, method: str, key: str, body: object | None = None) -> None:
        if not key or key in {".", ".."}:
            raise ValueError("Invalid vault secret key.")
        await self._request(
            method, f"secrets/{quote(key, safe='')}", body=body, read_response=False
        )
        self._invalidate()
