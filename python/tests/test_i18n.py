"""Verify locale packages, plural resolution, deep merges, and localized formatting."""

from datetime import UTC, datetime, timedelta

import pytest

from molecule_api.bonds.simple_i18n import LocaleConfig, SimpleI18n
from molecule_api.i18n import I18nProvider, interpolate, nested_translation


def test_translation_prefers_flat_keys_and_preserves_fallbacks():
    translator = SimpleI18n("es", [LocaleConfig("es", "Spanish")])
    assert isinstance(translator, I18nProvider)
    translator.add_translations("en", {"nested": {"one": "First", "two": "Second"}})
    translator.add_translations(
        "en", {"nested.one": "Flat", "nested": {"three": "Third"}}
    )
    assert (
        nested_translation({"a": {"b": "inside"}, "a.b": "outside"}, "a.b") == "outside"
    )
    assert translator.translate("nested.one") == "Flat"
    assert translator.exists("nested.two")
    assert translator.translate("nested.three", locale="anything") == "Third"
    assert (
        translator.translate("missing", {"name": "Ana"}, default="Hello {{ name }}")
        == "Hello Ana"
    )
    assert translator.translate("missing", default="") == ""
    assert (
        interpolate("{{ name }} {{ missing }} {{flag}}", {"name": "Ana", "flag": True})
        == "Ana {{missing}} true"
    )
    with pytest.raises(LookupError):
        translator.set_locale("x-missing")


def test_package_loading_plural_rules_and_number_formats():
    translator = SimpleI18n()
    translator.add_package("@molecule/api-locales-user")
    translator.add_translations(
        "ru",
        {
            "items": "base",
            "items_one": "one",
            "items_few": "few {{count}}",
            "items_many": "many",
        },
    )
    assert translator.translate("items", count=1, locale="ru") == "one"
    assert translator.translate("items", count=3, locale="ru") == "few 3"
    assert translator.translate("items", count=6, locale="ru") == "many"
    translator.set_locale("ar")
    assert translator.get_direction() == "rtl"
    translator.set_locale("en")
    assert translator.format_number(1234.5) == "1,234.5"
    assert translator.format_number(1.25, style="currency", currency="USD") == "$1.25"
    assert translator.format_number(0.25, style="percent") == "25%"
    assert (
        translator.format_list(["apple", "banana", "pear"]) == "apple, banana, and pear"
    )
    now = datetime(2026, 12, 6, tzinfo=UTC)
    assert (
        translator.format_relative_time(now - timedelta(hours=2), unit="hours", now=now)
        == "2 hours ago"
    )
