"""In-memory translation catalogs with CLDR plural and formatting support."""

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Literal

from babel import Locale, UnknownLocaleError, dates, lists, numbers, units

from molecule_api.i18n import interpolate, nested_translation
from molecule_api.locales import available_locales, translations

_UNITS = {
    "second": 1,
    "minute": 60,
    "hour": 3600,
    "day": 86400,
    "week": 604800,
    "month": 2592000,
    "quarter": 7776000,
    "year": 31536000,
}
DateStyle = Literal["full", "long", "medium", "short"]


@dataclass(frozen=True)
class LocaleConfig:
    """A configured language and its translation dictionary."""

    code: str
    name: str
    direction: Literal["ltr", "rtl"] = "ltr"
    translations: Mapping[str, object] = field(default_factory=dict)


def _locale(code: str) -> Locale:
    try:
        return Locale.parse(code.replace("_", "-"), sep="-")
    except (ValueError, UnknownLocaleError):
        return Locale("en")


def _merge(
    base: Mapping[str, object], updates: Mapping[str, object]
) -> dict[str, object]:
    output = dict(base)
    for key, value in updates.items():
        prior = output.get(key)
        if isinstance(value, Mapping):
            output[key] = _merge(prior if isinstance(prior, Mapping) else {}, value)
        else:
            output[key] = value
    return output


class SimpleI18n:
    """Register locale packages and translate with English and caller fallbacks."""

    def __init__(
        self, locale: str = "en", initial: Sequence[LocaleConfig] = ()
    ) -> None:
        self.locale = locale
        self._catalogs = {"en": LocaleConfig("en", "English")}
        for config in initial:
            self.add_locale(config)

    def add_locale(self, config: LocaleConfig) -> None:
        """Register a locale and retain a copy of its translations."""
        self._catalogs[config.code] = LocaleConfig(
            config.code, config.name, config.direction, _merge({}, config.translations)
        )

    def set_locale(self, code: str) -> None:
        """Select a locale that has been registered."""
        if code not in self._catalogs:
            raise LookupError(f"Locale {code!r} not found")
        self.locale = code

    def get_locales(self) -> tuple[LocaleConfig, ...]:
        """List registered languages."""
        return tuple(self._catalogs.values())

    def add_translations(
        self, locale: str, entries: Mapping[str, object], namespace: str | None = None
    ) -> None:
        """Deep-merge new entries into the locale's dictionary."""
        config = self._catalogs.get(locale, LocaleConfig(locale, locale))
        entries = {namespace: entries} if namespace else entries
        self._catalogs[locale] = LocaleConfig(
            locale, config.name, config.direction, _merge(config.translations, entries)
        )

    def add_package(self, package_id: str) -> None:
        """Register all languages of a generated Molecule locale package."""
        for language in available_locales(package_id):
            if language not in self._catalogs:
                parsed = _locale(language)
                self.add_locale(
                    LocaleConfig(
                        language,
                        parsed.display_name or language,
                        "rtl" if parsed.character_order == "right-to-left" else "ltr",
                    )
                )
            self.add_translations(language, translations(package_id, language))

    def _find(self, key: str, locale: str, plural: str | None = None) -> str | None:
        choices = (f"{key}_{plural}", f"{key}_other", key) if plural else (key,)
        for candidate in dict.fromkeys((locale, "en")):
            config = self._catalogs.get(candidate)
            if config:
                for choice in choices:
                    match = nested_translation(config.translations, choice)
                    if match is not None:
                        return match
        return None

    def translate(
        self,
        key: str,
        values: Mapping[str, object] | None = None,
        *,
        default: str | None = None,
        count: float | None = None,
        locale: str | None = None,
    ) -> str:
        """Resolve a plural or ordinary translation and interpolate its variables."""
        target = locale or self.locale
        plural = str(_locale(target).plural_form(count)) if count is not None else None
        found = self._find(key, target, plural)
        text = found if found is not None else default if default is not None else key
        if count is not None:
            values = {"count": count, **(values or {})}
        return interpolate(text, values) if values is not None else text

    def exists(self, key: str) -> bool:
        """Determine whether the active locale or English supplies the key."""
        return self._find(key, self.locale) is not None

    def get_direction(self) -> str:
        """Return the active catalog's text direction."""
        config = self._catalogs.get(self.locale)
        return config.direction if config else "ltr"

    def format_number(
        self,
        value: float,
        *,
        style: str = "decimal",
        currency: str | None = None,
        unit: str | None = None,
        use_grouping: bool = True,
    ) -> str:
        """Format numbers, currencies, percentages, or CLDR measurement units."""
        locale = _locale(self.locale)
        if style == "currency" and currency:
            return numbers.format_currency(
                value, currency, locale=locale, group_separator=use_grouping
            )
        if style == "percent":
            return numbers.format_percent(
                value, locale=locale, group_separator=use_grouping
            )
        if style == "unit" and unit:
            return units.format_unit(value, unit, locale=locale)
        return numbers.format_decimal(
            value, locale=locale, group_separator=use_grouping
        )

    def format_date(
        self,
        value: datetime,
        *,
        date_style: DateStyle = "medium",
        time_style: DateStyle | None = None,
    ) -> str:
        """Format a date, optionally including its local time."""
        locale = _locale(self.locale)
        if time_style is not None:
            return dates.format_datetime(value, date_style, locale=locale)
        return dates.format_date(value, date_style, locale=locale)

    def format_relative_time(
        self, value: datetime, *, unit: str | None = None, now: datetime | None = None
    ) -> str:
        """Express elapsed or future time in the active locale."""
        difference = (value - (now or datetime.now(UTC))).total_seconds()
        if unit:
            unit = unit.removesuffix("s")
            if unit not in _UNITS:
                raise ValueError(f"Unknown relative-time unit {unit!r}")
            difference = math.floor(difference / _UNITS[unit] + 0.5) * _UNITS[unit]
        granularity = {"quarter": "month"}.get(unit, unit) if unit else "second"
        return dates.format_timedelta(
            timedelta(seconds=difference),
            granularity=granularity,
            add_direction=True,
            threshold=float("inf") if unit else 1.0,
            locale=_locale(self.locale),
        )

    def format_list(self, values: Sequence[str], *, type: str = "conjunction") -> str:
        """Format a localized conjunction, disjunction or measurement list."""
        style = {"conjunction": "standard", "disjunction": "or", "unit": "unit"}[type]
        return lists.format_list(list(values), style=style, locale=_locale(self.locale))
