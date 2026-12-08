"""Configuration rules and typed access through the active provider."""

import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n

_NUMBER_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_NUMBER_DECIMAL = re.compile(
    r"[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|Infinity)"
)
_NUMBER_RADIX = re.compile(r"0(?:[xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)")


@dataclass(frozen=True)
class ConfigRule:
    """Validation metadata for a single configuration key."""

    key: str
    type: Literal["string", "number", "boolean", "json"] | None = None
    required: bool = False
    default: Any = None
    secret: bool = False
    pattern: str | None = None
    minimum: float | None = None
    maximum: float | None = None
    choices: tuple[Any, ...] | None = None
    description: str | None = None


@dataclass(frozen=True)
class ConfigIssue:
    """A validation issue with the configuration key instead of its value."""

    key: str
    message: str


@dataclass(frozen=True)
class ConfigValidation:
    """Validity and validation diagnostics."""

    valid: bool
    errors: tuple[ConfigIssue, ...] = ()
    warnings: tuple[ConfigIssue, ...] = ()


@runtime_checkable
class ConfigProvider(Protocol):
    """Read and validate application-supplied configuration."""

    def get(self, key: str, default: Any = None) -> Any: ...
    def get_required(self, key: str) -> Any: ...
    def get_all(self) -> Mapping[str, Any]: ...
    def has(self, key: str) -> bool: ...


@runtime_checkable
class ConfigLocaleAware(Protocol):
    def set_default_config_locale(self, locale: I18n) -> None: ...


def parse_config_number(value: str) -> float | None:
    """Parse the numeric formats accepted by the upstream configuration provider."""
    value = value.strip(_NUMBER_WHITESPACE)
    if not value:
        return 0.0
    if _NUMBER_DECIMAL.fullmatch(value):
        return float(value)
    if _NUMBER_RADIX.fullmatch(value):
        try:
            return float(int(value, 0))
        except OverflowError:
            return math.inf
    return None


def _reject_json_constant(_: str) -> None:
    raise ValueError("Invalid JSON constant")


def parse_config_json(value: str) -> Any:
    """Decode the JSON data types accepted by the configuration contract."""
    return json.loads(value, parse_constant=_reject_json_constant)


class Config:
    """Read values using the provider bonded to this application."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ConfigProvider) -> None:
        """Register a config provider for this application."""
        self.bonds.bond("config", provider)

    def get_provider(self) -> ConfigProvider:
        """Return the active config provider."""
        return self.bonds.require("config", as_type=ConfigProvider)

    def has_provider(self) -> bool:
        """Check whether an application has a configuration provider."""
        return self.bonds.is_bonded("config")

    def get(self, key: str, default: Any = None) -> Any:
        """Read an optional value or use the supplied default."""
        return self.get_provider().get(key, default)

    def get_required(self, key: str) -> Any:
        """Read a required value or raise if absent."""
        return self.get_provider().get_required(key)

    def get_string(self, key: str, default: str | None = None) -> str | None:
        """Read a configuration value without parsing it."""
        return self.get(key, default)

    def get_number(self, key: str, default: float | None = None) -> float | None:
        """Read a parseable number or fall back to the caller's default."""
        value = self.get(key)
        numeric = parse_config_number(str(value)) if value is not None else None
        return default if numeric is None else numeric

    def get_boolean(self, key: str, default: bool | None = None) -> bool | None:
        """Recognize true, one and yes as enabled values."""
        value = self.get(key)
        return default if value is None else str(value).lower() in {"true", "1", "yes"}

    def get_json(self, key: str, default: Any = None) -> Any:
        """Read JSON or fall back to the caller's default."""
        value = self.get(key)
        try:
            return parse_config_json(value) if value is not None else default
        except (ValueError, TypeError):
            return default

    def has(self, key: str) -> bool:
        """Check for a defined configuration key."""
        return self.get_provider().has(key)

    def validate(self, rules: Sequence[ConfigRule]) -> ConfigValidation:
        """Validate settings through a provider that advertises validation."""
        validate = getattr(self.get_provider(), "validate", None)
        if validate is None:
            raise TypeError("The configuration provider does not support validation")
        return validate(rules)
