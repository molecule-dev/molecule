"""Secret provider contracts, definition registry, and redacted configuration reports."""

import logging
import os
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol, cast, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.http import ApiError

BOND_TYPE = "secrets"
_PROVISIONER = "secret-provisioner"
_DEFINITION = "secret-definition"
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SecretDefinition:
    key: str
    description: str
    required: bool = True
    help_url: str | None = None
    pattern: str | None = None
    example: str | None = field(default=None, repr=False)
    default: str | None = field(default=None, repr=False)


@dataclass(frozen=True)
class Secret:
    key: str
    value: str | None = field(default=None, repr=False)
    required: bool = True
    description: str | None = None
    help_url: str | None = None
    pattern: str | None = None
    example: str | None = field(default=None, repr=False)


@dataclass(frozen=True)
class PackageSecrets:
    package: str
    secrets: Sequence[SecretDefinition]


@dataclass(frozen=True)
class SecretValidation:
    key: str
    valid: bool
    value: Literal["***"] | None = None
    error: str | None = None


@dataclass(frozen=True)
class ConfigReportEntry:
    key: str
    status: Literal["set", "default", "missing"]
    required: bool
    description: str
    help_url: str | None


@dataclass(frozen=True)
class ConfigReport:
    ok: bool
    entries: list[ConfigReportEntry]
    missing_required: list[ConfigReportEntry]
    missing_optional: list[ConfigReportEntry]


@runtime_checkable
class SecretsProvider(Protocol):
    """The operations supported by all secret sources."""

    @property
    def name(self) -> str: ...
    async def get(self, key: str) -> str | None: ...
    async def get_many(self, keys: Sequence[str]) -> dict[str, str | None]: ...
    async def is_available(self) -> bool: ...


COMMON_SECRETS = {
    definition.key: definition
    for definition in (
        SecretDefinition(
            "JWT_PRIVATE_KEY",
            "RSA private key (PEM) for signing JWTs. Generate with: "
            "openssl genpkey -algorithm RSA -out private.pem -pkeyopt rsa_keygen_bits:2048",
        ),
        SecretDefinition(
            "JWT_PUBLIC_KEY",
            "RSA public key (PEM) for verifying JWTs. Derive from the private key with: "
            "openssl rsa -pubout -in private.pem -out public.pem",
        ),
        SecretDefinition(
            "NODE_ENV",
            "Node.js environment",
            default="development",
            example="production",
        ),
        SecretDefinition("PORT", "Server port", default="3000", example="3000"),
        SecretDefinition(
            "APP_URL",
            "Public URL of the application",
            required=False,
            example="https://myapp.com",
        ),
    )
}


@dataclass(frozen=True)
class ProvisionerOptions:
    non_interactive: bool = False
    secrets_provider: SecretsProvider | None = None
    sandbox: bool = False


@dataclass(frozen=True)
class ProvisionerResult:
    success: bool
    secrets: dict[str, str] | None = field(default=None, repr=False)
    error: str | None = None
    message: str | None = None


@dataclass(frozen=True)
class HealthCheckResult:
    service: str
    healthy: bool
    latency_ms: float | None = None
    error: str | None = None
    details: dict[str, object] | None = None


class ServiceProvisioner(Protocol):
    service: str
    display_name: str
    secrets: Sequence[SecretDefinition]

    async def is_configured(self) -> bool: ...
    async def setup(
        self, options: ProvisionerOptions | None = None
    ) -> ProvisionerResult: ...
    async def validate(self) -> HealthCheckResult: ...
    def get_setup_instructions(self) -> str: ...


class Secrets:
    """Resolve and report secret presence through an application's active registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: SecretsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)
        self.register_provider_definitions(provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> SecretsProvider | None:
        if self.has_provider():
            return self.bonds.require(BOND_TYPE, as_type=SecretsProvider)
        return None

    def register_secret(self, definition: SecretDefinition) -> None:
        self.bonds.bond(_DEFINITION, definition.key, definition)

    def register_secrets(self, definitions: Iterable[SecretDefinition]) -> None:
        for definition in definitions:
            self.register_secret(definition)

    def register_provider_definitions(self, provider: object) -> None:
        """Record declarations from any bonded integration without resolving their values."""
        self.register_secrets(getattr(provider, "secret_definitions", ()))

    def get_secret_definition(self, key: str) -> SecretDefinition | None:
        if self.bonds.is_bonded(_DEFINITION, key):
            return self.bonds.require(_DEFINITION, key, as_type=SecretDefinition)
        return COMMON_SECRETS.get(key)

    def get_secret_definitions(self, keys: Sequence[str]) -> list[SecretDefinition]:
        return [
            definition
            for key in keys
            if (definition := self.get_secret_definition(key)) is not None
        ]

    def get_all_secret_definitions(self) -> list[SecretDefinition]:
        keys = dict.fromkeys((*COMMON_SECRETS, *self.bonds.get_all(_DEFINITION)))
        return self.get_secret_definitions(tuple(keys))

    def register_provisioner(self, provisioner: ServiceProvisioner) -> None:
        self.bonds.bond(_PROVISIONER, provisioner.service, provisioner)

    def get_provisioner(self, service: str) -> ServiceProvisioner | None:
        return cast(ServiceProvisioner | None, self.bonds.get(_PROVISIONER, service))

    def get_all_provisioners(self) -> list[ServiceProvisioner]:
        return [
            cast(ServiceProvisioner, value)
            for value in self.bonds.get_all(_PROVISIONER).values()
        ]

    def get_provisioner_for_secret(self, key: str) -> ServiceProvisioner | None:
        return next(
            (
                provider
                for provider in self.get_all_provisioners()
                if any(item.key == key for item in provider.secrets)
            ),
            None,
        )

    async def get(self, key: str) -> str | None:
        provider = self.get_provider()
        return await provider.get(key) if provider is not None else os.getenv(key)

    async def get_many(self, keys: Sequence[str]) -> dict[str, str | None]:
        provider = self.get_provider()
        if provider is not None:
            return await provider.get_many(keys)
        return {key: os.getenv(key) for key in keys}

    async def get_required(self, key: str) -> str:
        if value := await self.get(key):
            return value
        raise LookupError(
            f"Required secret {key!r} is not set. Check your environment configuration."
        )

    async def validate(
        self, definitions: Iterable[SecretDefinition]
    ) -> list[SecretValidation]:
        results = []
        for definition in definitions:
            value = await self.get(definition.key)
            error = None
            if definition.required and not value:
                error = f"Required secret {definition.key!r} is not set"
            if (
                value
                and definition.pattern
                and re.search(definition.pattern, value) is None
            ):
                error = f"Secret {definition.key!r} does not match expected pattern"
            results.append(
                SecretValidation(
                    definition.key, error is None, "***" if value else None, error
                )
            )
        return results

    async def is_configured(self, definitions: Iterable[SecretDefinition]) -> bool:
        return all(item.valid for item in await self.validate(definitions))

    async def sync_to_env(self, keys: Sequence[str]) -> None:
        provider = self.get_provider()
        if provider is None:
            return
        if callable(sync := getattr(provider, "sync_to_env", None)):
            await sync(keys)
            return
        values = await provider.get_many(keys)
        for key in keys:
            if (value := values.get(key)) is not None:
                os.environ[key] = value

    async def resolve_all(self, keys: Sequence[str] | None = None) -> None:
        requested = (
            [definition.key for definition in self.get_all_secret_definitions()]
            if keys is None
            else keys
        )
        if requested:
            await self.sync_to_env(requested)

    async def build_config_report(
        self, keys: Sequence[str] | None = None
    ) -> ConfigReport:
        definitions = (
            self.get_all_secret_definitions()
            if keys is None
            else self.get_secret_definitions(keys)
        )
        entries = []
        for definition in definitions:
            value = await self._report_value(definition.key)
            status = (
                "set"
                if value
                else "default"
                if definition.default is not None
                else "missing"
            )
            entries.append(
                ConfigReportEntry(
                    definition.key,
                    status,
                    definition.required,
                    definition.description,
                    definition.help_url,
                )
            )
        missing_required = [
            entry for entry in entries if entry.status == "missing" and entry.required
        ]
        missing_optional = [
            entry
            for entry in entries
            if entry.status == "missing" and not entry.required
        ]
        return ConfigReport(
            not missing_required, entries, missing_required, missing_optional
        )

    async def _report_value(self, key: str) -> str | None:
        try:
            if (value := await self.get(key)) is not None:
                return value
        except Exception:  # noqa: BLE001 - a provider outage cannot prevent a presence report
            logger.debug(
                "Provider lookup failed for %s while building the secret report", key
            )
        return os.getenv(key)

    def config_not_configured_error(
        self, key: str, capability: str | None = None
    ) -> ApiError:
        definition = self.get_secret_definition(key)
        message = f"{key} is not set" + (
            f" — {capability} is disabled." if capability else "."
        )
        if definition is not None:
            message += f" {definition.description}"
            if definition.help_url:
                message += f" Get it at {definition.help_url} and add it to api/.env."
        return ApiError(503, "config.notConfigured", message)


def log_config_report(report: ConfigReport) -> ConfigReport:
    """Log secret names and setup instructions with values removed."""
    for entry in report.missing_required:
        help_text = f" (get it at {entry.help_url})" if entry.help_url else ""
        logger.warning(
            "config: %s is not set — %s%s", entry.key, entry.description, help_text
        )
    if report.missing_optional:
        logger.info(
            "config: optional secrets not set: %s",
            ", ".join(item.key for item in report.missing_optional),
        )
    logger.info(
        "config: %s/%s registered secrets configured",
        len(report.entries) - len(report.missing_required),
        len(report.entries),
    )
    return report
