"""Language contracts and provider-independent translation helpers."""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from math import isfinite, isnan
from typing import Literal, Protocol, TypedDict, Unpack, runtime_checkable

from molecule_api.bond import BondRegistry

_PLACEHOLDER = re.compile(r"\{\{\s*(\w+)\s*\}\}", re.ASCII)
type DateStyle = Literal["full", "long", "medium", "short"]
type DateValue = date | int | float | str


@dataclass(frozen=True)
class LocaleConfig:
    """A registered language and its translation catalog."""

    code: str
    name: str
    direction: Literal["ltr", "rtl"] = "ltr"
    translations: Mapping[str, object] = field(default_factory=dict)
    native_name: str | None = None


class NumberFormatOptions(TypedDict, total=False):
    style: str
    currency: str | None
    unit: str | None
    use_grouping: bool
    minimum_fraction_digits: int | None
    maximum_fraction_digits: int | None


class DateFormatOptions(TypedDict, total=False):
    date_style: DateStyle | None
    time_style: DateStyle | None
    relative: bool


@runtime_checkable
class I18nProvider(Protocol):
    """Translation operations consumed by Molecule features."""

    def translate(
        self,
        key: str,
        values: Mapping[str, object] | None = None,
        *,
        default: str | None = None,
        count: float | None = None,
        locale: str | None = None,
    ) -> str: ...
    def exists(self, key: str) -> bool: ...


@runtime_checkable
class LocaleProvider(I18nProvider, Protocol):
    """A translator that manages locale catalogs and formats localized values."""

    def get_locale(self) -> str: ...
    def get_locales(self) -> Sequence[LocaleConfig]: ...
    def set_locale(self, code: str) -> None: ...
    def add_locale(self, config: LocaleConfig) -> None: ...
    def add_translations(
        self, locale: str, entries: Mapping[str, object], namespace: str | None = None
    ) -> None: ...
    def format_number(
        self, value: float, **options: Unpack[NumberFormatOptions]
    ) -> str: ...
    def format_date(
        self, value: DateValue, **options: Unpack[DateFormatOptions]
    ) -> str: ...
    def format_relative_time(
        self, value: DateValue, *, unit: str | None = None
    ) -> str: ...
    def format_list(
        self, values: Sequence[str], *, type: str = "conjunction"
    ) -> str: ...
    def get_direction(self) -> str: ...


class I18n:
    """Use a project's current translator and lazily create its default catalog."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: LocaleProvider) -> None:
        self._bonds.bond("i18n", provider)

    def has_provider(self) -> bool:
        return self._bonds.is_bonded("i18n")

    def get_provider(self) -> LocaleProvider:
        if not self.has_provider():
            from molecule_api.bonds.simple_i18n import DefaultI18n

            self.set_provider(DefaultI18n())
        return self._bonds.require("i18n", as_type=LocaleProvider)

    def get_locale(self) -> str:
        return self.get_provider().get_locale()

    def set_locale(self, code: str) -> None:
        self.get_provider().set_locale(code)

    def add_locale(self, config: LocaleConfig) -> None:
        self.get_provider().add_locale(config)

    def add_translations(
        self, locale: str, entries: Mapping[str, object], namespace: str | None = None
    ) -> None:
        self.get_provider().add_translations(locale, entries, namespace)

    def register_locale_module(self, exports: Mapping[str, object]) -> None:
        """Register the translation dictionaries exported by a locale module."""
        for code, entries in exports.items():
            if isinstance(entries, Mapping) and isinstance(
                next(iter(entries.values()), None), str
            ):
                self.add_translations("zh-TW" if code == "zhTW" else code, entries)

    def translate(
        self,
        key: str,
        values: Mapping[str, object] | None = None,
        *,
        default: str | None = None,
        count: float | None = None,
        locale: str | None = None,
    ) -> str:
        provider = self._bonds.get("i18n")
        if isinstance(provider, I18nProvider):
            return provider.translate(
                key, values, default=default, count=count, locale=locale
            )
        fallback = key if default is None else default
        return interpolate(fallback, values) if values is not None else fallback

    def format_number(
        self, value: float, **options: Unpack[NumberFormatOptions]
    ) -> str:
        return self.get_provider().format_number(value, **options)

    def format_date(
        self, value: DateValue, **options: Unpack[DateFormatOptions]
    ) -> str:
        return self.get_provider().format_date(value, **options)

    def format_relative_time(self, value: DateValue, *, unit: str | None = None) -> str:
        return self.get_provider().format_relative_time(value, unit=unit)


def get_plural_form(count: float, locale: str) -> str:
    """Determine the cardinal plural category for a count and locale."""
    from molecule_api.bonds.simple_i18n import get_plural_form as resolve

    return resolve(count, locale)


def nested_translation(entries: Mapping[str, object], key: str) -> str | None:
    """Prefer a flat dotted key, then walk a nested translation namespace."""
    direct = entries.get(key)
    if isinstance(direct, str):
        return direct
    current: object = entries
    for part in key.split("."):
        if not isinstance(current, Mapping):
            return None
        current = current.get(part)
    return current if isinstance(current, str) else None


def interpolate(text: str, values: Mapping[str, object]) -> str:
    """Replace placeholders while retaining unresolved variable names."""

    def substitute(match: re.Match[str]) -> str:
        key = match[1]
        if key not in values:
            return "{{" + key + "}}"
        value = values[key]
        if isinstance(value, bool):
            return str(value).lower()
        if isinstance(value, date):
            return f"{value.month}/{value.day}/{value.year}"
        if isinstance(value, float):
            if value == 0:
                return "0"
            if not isfinite(value):
                return (
                    "NaN" if isnan(value) else "Infinity" if value > 0 else "-Infinity"
                )
            if 1e-6 <= abs(value) < 1e21:
                return format(Decimal(str(value)).normalize(), "f")
            return str(value).replace("e-0", "e-")
        return "null" if value is None else str(value)

    return _PLACEHOLDER.sub(substitute, text)
