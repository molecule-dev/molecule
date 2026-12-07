"""In-memory translation catalogs with CLDR plural and formatting support."""

import math
import re
from collections.abc import Mapping, Sequence
from copy import copy
from dataclasses import replace
from datetime import UTC, date, datetime, time
from decimal import ROUND_HALF_UP, Decimal, localcontext
from typing import Literal

from babel import Locale, UnknownLocaleError, dates, lists, localedata, numbers, units

from molecule_api.i18n import (
    DateStyle,
    DateValue,
    LocaleConfig,
    interpolate,
    nested_translation,
)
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
_AUTO_UNITS = ("year", "month", "day", "hour", "minute")
_RTL_LANGUAGES = {"ar", "he", "fa", "ur", "ps", "sd", "yi"}
_RESERVED_KEYS = {"__proto__", "constructor", "prototype"}
_CURRENCY = re.compile(r"[A-Za-z]{3}")
_DIGIT_ZERO = {
    "arab": "٠",
    "arabext": "۰",
    "beng": "০",
    "deva": "०",
    "gujr": "૦",
    "guru": "੦",
    "khmr": "០",
    "knda": "೦",
    "laoo": "໐",
    "mlym": "൦",
    "mymr": "၀",
    "orya": "୦",
    "tamldec": "௦",
    "telu": "౦",
    "thai": "๐",
    "tibt": "༠",
}


def _locale(code: str) -> Locale:
    try:
        return Locale.parse(code.replace("_", "-"), sep="-")
    except (ValueError, UnknownLocaleError):
        return Locale("en")


def _local_digits(text: str, locale: Locale) -> str:
    zero = _DIGIT_ZERO.get(locale.default_numbering_system)
    if zero is None:
        return text
    return text.translate(
        str.maketrans("0123456789", "".join(chr(ord(zero) + n) for n in range(10)))
    )


def _merge(
    base: Mapping[str, object], updates: Mapping[str, object]
) -> dict[str, object]:
    output = dict(base)
    for key, value in updates.items():
        if key in _RESERVED_KEYS:
            continue
        prior = output.get(key)
        if isinstance(value, Mapping):
            output[key] = _merge(prior if isinstance(prior, Mapping) else {}, value)
        else:
            output[key] = value
    return output


def get_plural_form(count: float, locale: str) -> str:
    """Resolve the cardinal CLDR category with Intl's default rounding."""
    if not math.isfinite(count):
        return "other"
    with localcontext() as context:
        context.prec = 350
        rounded = Decimal(str(count)).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)
        return str(_locale(locale).plural_form(rounded.normalize()))


def _date(value: DateValue) -> datetime:
    if isinstance(value, datetime):
        return value.astimezone()
    if isinstance(value, date):
        return datetime.combine(value, time.min, tzinfo=UTC).astimezone()
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value / 1000, UTC).astimezone()
    parsed = datetime.fromisoformat(value)
    if len(value) == 10:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone()


def _fraction_digits(
    minimum: int | None, maximum: int | None, defaults: tuple[int, int]
) -> tuple[int, int]:
    for value in (minimum, maximum):
        if value is not None and (type(value) is not int or not 0 <= value <= 100):
            raise ValueError("Fraction digits must be integers from 0 through 100")
    low = (
        min(defaults[0], maximum)
        if minimum is None and maximum is not None
        else minimum
    )
    low = defaults[0] if low is None else low
    high = max(defaults[1], low) if maximum is None else maximum
    if low > high:
        raise ValueError(
            "Minimum fraction digits must not exceed maximum fraction digits"
        )
    return low, high


class SimpleI18n:
    """Register locale packages and translate with English and caller fallbacks."""

    def __init__(
        self, locale: str = "en", initial: Sequence[LocaleConfig] = ()
    ) -> None:
        self.locale = locale
        self._catalogs: dict[str, LocaleConfig] = {}
        for config in initial:
            self.add_locale(config)
        self._catalogs.setdefault("en", LocaleConfig("en", "English"))

    def add_locale(self, config: LocaleConfig) -> None:
        """Register a locale and retain a copy of its translations."""
        self._catalogs[config.code] = LocaleConfig(
            config.code,
            config.name,
            config.direction,
            _merge({}, config.translations),
            config.native_name,
        )

    def get_locale(self) -> str:
        """Return the selected locale without resolving a per-call override."""
        return self.locale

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
            locale,
            config.name,
            config.direction,
            _merge(config.translations, entries),
            config.native_name,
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
        for candidate in dict.fromkeys((locale, "en")):
            config = self._catalogs.get(candidate)
            if config:
                if plural:
                    match = nested_translation(
                        config.translations, f"{key}_{plural}"
                    ) or nested_translation(config.translations, f"{key}_other")
                    if match is not None:
                        return match
                if (match := nested_translation(config.translations, key)) is not None:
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
        target = self.locale if locale is None else locale
        plural = get_plural_form(count, target) if count is not None else None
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
        minimum_fraction_digits: int | None = None,
        maximum_fraction_digits: int | None = None,
    ) -> str:
        """Format numbers, currencies, percentages, or CLDR measurement units."""
        locale = _locale(self.locale)
        pattern = locale.decimal_formats[None]
        defaults = (0, 3)
        if style == "currency":
            if currency is None or not _CURRENCY.fullmatch(currency):
                raise ValueError(
                    "Currency formatting requires a three-letter currency code"
                )
            currency = currency.upper()
            pattern = locale.currency_formats["standard"]
            digits = numbers.get_currency_precision(currency)
            defaults = (digits, digits)
        elif style == "percent":
            pattern = locale.percent_formats[None]
            defaults = (0, 0)
        elif style == "unit":
            if not unit:
                raise ValueError("Unit formatting requires a measurement unit")
        elif style != "decimal":
            raise ValueError(f"Unknown number format style {style!r}")

        pattern = copy(pattern)
        pattern.frac_prec = _fraction_digits(
            minimum_fraction_digits, maximum_fraction_digits, defaults
        )
        if not use_grouping:
            pattern.grouping = (1000, 1000)
        with localcontext() as context:
            context.prec = 450
            context.rounding = ROUND_HALF_UP
            if style == "unit" and unit is not None:
                formatted = units.format_unit(
                    value,
                    unit,
                    length="short",
                    format=pattern,
                    locale=locale,
                    numbering_system="default",
                )
            else:
                formatted = pattern.apply(
                    value,
                    locale,
                    currency=currency if style == "currency" else None,
                    currency_digits=False,
                    group_separator=use_grouping,
                    numbering_system="default",
                )
        if style == "percent":
            symbols = locale.number_symbols[locale.default_numbering_system]
            formatted = formatted.replace("%", symbols.get("percentSign", "%"))
        return _local_digits(formatted, locale)

    def format_date(
        self,
        value: DateValue,
        *,
        date_style: DateStyle | None = None,
        time_style: DateStyle | None = None,
        relative: bool = False,
    ) -> str:
        """Format a date, optionally including its local time."""
        if relative:
            return self.format_relative_time(value)
        moment = _date(value)
        locale = _locale(self.locale)
        if date_style is None and time_style is None:
            return _local_digits(
                dates.format_skeleton("yMd", moment, locale=locale), locale
            )
        if time_style is None:
            return _local_digits(
                dates.format_date(moment, date_style, locale=locale), locale
            )
        clock = dates.format_time(moment, time_style, locale=locale)
        if locale.language == "en":
            clock = clock.replace("\u202f", " ")
        if date_style is None:
            return _local_digits(clock, locale)
        calendar = dates.format_date(moment, date_style, locale=locale)
        combined = (
            dates.get_datetime_format(date_style, locale=locale)
            .replace("'", "")
            .replace("{1}", calendar)
            .replace("{0}", clock)
        )
        return _local_digits(combined, locale)

    def format_relative_time(
        self, value: DateValue, *, unit: str | None = None, now: datetime | None = None
    ) -> str:
        """Express elapsed or future time in the active locale."""
        difference = (_date(value) - _date(now or datetime.now(UTC))).total_seconds()
        if unit is None:
            difference = self._automatic_relative_seconds(difference)
        chosen = (
            unit.removesuffix("s")
            if unit
            else next(
                (name for name in _AUTO_UNITS if abs(difference) >= _UNITS[name]),
                "second",
            )
        )
        if chosen not in _UNITS:
            raise ValueError(f"Unknown relative-time unit {unit!r}")
        amount = math.floor(difference / _UNITS[chosen] + 0.5)
        locale = _locale(self.locale)
        if named := dates.get_relative_name(chosen, amount, locale=locale):
            return named
        fields = localedata.load(str(locale))["date_fields"][chosen]
        patterns = fields["past" if amount < 0 else "future"]
        magnitude = abs(amount)
        pattern = patterns.get(str(locale.plural_form(magnitude)), patterns["other"])
        return pattern.format(
            _local_digits(
                numbers.format_decimal(
                    magnitude, locale=locale, numbering_system="default"
                ),
                locale,
            )
        )

    def _automatic_relative_seconds(self, difference: float) -> float:
        return difference

    def format_list(self, values: Sequence[str], *, type: str = "conjunction") -> str:
        """Format a localized conjunction, disjunction or measurement list."""
        style = {"conjunction": "standard", "disjunction": "or", "unit": "unit"}[type]
        return lists.format_list(list(values), style=style, locale=_locale(self.locale))


class DefaultI18n(SimpleI18n):
    """The core's automatically installed catalog and Intl fallback behavior."""

    def __init__(self, locale: str = "en") -> None:
        super().__init__(locale, (LocaleConfig(locale, locale),))
        if locale != "en":
            self._catalogs.pop("en")

    def add_locale(self, config: LocaleConfig) -> None:
        current = self._catalogs.get(config.code)
        self._catalogs[config.code] = replace(
            config, translations=current.translations if current else {}
        )

    def translate(
        self,
        key: str,
        values: Mapping[str, object] | None = None,
        *,
        default: str | None = None,
        count: float | None = None,
        locale: str | None = None,
    ) -> str:
        return super().translate(
            key, values, default=default, locale=locale or self.locale
        )

    def exists(self, key: str) -> bool:
        config = self._catalogs.get(self.locale)
        return (
            config is not None
            and nested_translation(config.translations, key) is not None
        )

    def get_direction(self) -> Literal["ltr", "rtl"]:
        return "rtl" if self.locale.split("-")[0] in _RTL_LANGUAGES else "ltr"

    def _automatic_relative_seconds(self, difference: float) -> float:
        return math.floor(difference + 0.5)
