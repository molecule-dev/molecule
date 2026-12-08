"""Verify locale packages, plural resolution, deep merges, and localized formatting."""

import json
import subprocess
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from shutil import which

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.simple_i18n import LocaleConfig, SimpleI18n, get_plural_form
from molecule_api.i18n import I18n, I18nProvider, interpolate, nested_translation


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


def test_i18n_translation_helpers_match_original_typescript():
    node = which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/core/i18n/src/utilities.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript i18n helpers are required")
    cases = [
        ["{{\ufefflabel}} {{\u0085label}} {{missing}}", {"label": "Molecule"}],
        [
            "{{large}} {{small}} {{number}}",
            {"large": 1e21, "small": 1e-7, "number": 7.0},
        ],
        [
            "{{flag}} {{nothing}} {{empty}}",
            {"flag": False, "nothing": None, "empty": ""},
        ],
        [
            "{{array}} {{map}}",
            {"array": [1, None, [False, 2]], "map": {"name": "Example"}},
        ],
        ["{{when}}", {}],
    ]
    dictionary = {
        "article": {"title": "Nested", "body": "Body"},
        "article.title": "Flat",
        "empty": "",
    }
    keys = ["article.title", "article.body", "article.unknown", "article", "empty"]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            const { getNestedValue, interpolate } = await import(process.argv[1]);
            const { cases, dictionary, keys } = JSON.parse(readFileSync(0, 'utf8'));
            cases.at(-1)[1].when = new Date('2026-12-08T00:00:00Z');
            console.log(JSON.stringify({
              texts: cases.map(([text, values]) => interpolate(text, values)),
              resolved: keys.map(key => getNestedValue(dictionary, key)),
            }));
            """,
            source.as_uri(),
        ],
        input=json.dumps({"cases": cases, "dictionary": dictionary, "keys": keys}),
        env={"TZ": "UTC", "LANG": "en_US.UTF-8"},
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    cases[-1][1]["when"] = date(2026, 12, 8)
    assert {
        "texts": [interpolate(text, values) for text, values in cases],
        "resolved": [nested_translation(dictionary, key) for key in keys],
    } == json.loads(result.stdout)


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


def test_simple_i18n_uses_localized_formatting_options_and_validates_them():
    provider = SimpleI18n("en", [LocaleConfig("en", "English", native_name="English")])
    duration = datetime.now(UTC) + timedelta(hours=25)
    assert provider.get_locale() == "en"
    assert provider.get_locales()[0].native_name == "English"
    assert (
        provider.format_number(
            1324.055,
            use_grouping=False,
            minimum_fraction_digits=2,
            maximum_fraction_digits=2,
        )
        == "1324.06"
    )
    assert provider.format_number(42.3, style="currency", currency="jpy") == "¥42"
    assert provider.format_number(2, style="unit", unit="liter") == "2 L"
    assert provider.format_date(duration, relative=True) == "tomorrow"
    assert (
        provider.format_date("2026-12-07T12:00:00Z", time_style="short") == "12:00 PM"
    )
    for options in (
        {"minimum_fraction_digits": 4, "maximum_fraction_digits": 3},
        {"maximum_fraction_digits": -1},
        {"style": "currency"},
        {"style": "unit"},
    ):
        with pytest.raises(ValueError):
            provider.format_number(1, **options)


def test_core_i18n_fallback_registration_and_explicit_bond_swap():
    bonds = BondRegistry()
    translator = I18n(bonds)
    other = I18n(BondRegistry())
    assert (
        translator.translate("welcome", {"count": 3.0}, default="Hello {{count}}")
        == "Hello 3"
    )
    assert translator.translate("blank", default="") == ""
    assert not translator.has_provider()
    translator.register_locale_module(
        {
            "en": {"item": "English fallback", "item_one": "One"},
            "zhTW": {"welcome": "你好"},
            "none": [],
            "metadata": {"count": 1},
        }
    )
    assert translator.has_provider() and not other.has_provider()
    translator.add_translations("en", {"first": "one"}, namespace="menu")
    translator.add_translations(
        "en", {"second": "two", "__proto__": {"polluted": "unsafe"}}, namespace="menu"
    )
    translator.set_locale("zh-TW")
    assert translator.get_locale() == "zh-TW"
    assert translator.translate("welcome") == "你好"
    assert translator.translate("item", count=1) == "English fallback"
    assert not translator.get_provider().exists("item")
    assert translator.translate("menu.first") == "one"
    assert translator.translate("menu.second") == "two"
    assert (
        translator.translate("menu.__proto__.polluted", default="missing") == "missing"
    )
    with pytest.raises(LookupError):
        translator.set_locale("unknown")
    translator.add_locale(LocaleConfig("ar-SA", "Arabic"))
    translator.set_locale("ar-SA")
    assert translator.get_provider().get_direction() == "rtl"
    explicit = SimpleI18n()
    explicit.add_translations("en", {"item": "base", "item_one": "one"})
    translator.set_provider(explicit)
    assert translator.get_provider() is explicit
    assert translator.translate("item", count=1) == "one"
    assert translator.format_number(1234.5) == "1,234.5"
    assert translator.format_date("2026-12-07") == "12/7/2026"


def test_live_node_intl_comparison_for_supported_formats():
    node = which("node")
    if node is None:
        pytest.skip("A Node Intl runtime is needed for the differential comparison")
    languages = ["en", "de", "fr", "ar", "ja", "hi", "zh-TW"]
    oracle = """
import { readFileSync } from 'node:fs';
const locales = JSON.parse(readFileSync(0, 'utf8'));
const date = new Date('2026-12-07T12:00:00Z');
const data = Object.fromEntries(locales.map(locale => {
  const relative = new Intl.RelativeTimeFormat(locale, {numeric: 'auto'});
  const plural = new Intl.PluralRules(locale);
  return [locale, [
    new Intl.NumberFormat(locale, {minimumFractionDigits: 2, maximumFractionDigits: 2}).format(1324.055),
    new Intl.NumberFormat(locale, {style: 'percent'}).format(.251),
    new Intl.DateTimeFormat(locale, {dateStyle: 'short', timeStyle: 'medium'}).format(date),
    new Intl.DateTimeFormat(locale).format(date),
    relative.format(1, 'day'), relative.format(2, 'quarter'),
    [0, 1, 2, 3, 12, 1.0001, 2.125].map(count => plural.select(count)),
  ]];
}));
console.log(JSON.stringify(data));
"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", oracle],
        input=json.dumps(languages),
        env={"TZ": "UTC"},
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    now = datetime(2026, 12, 7, 12, tzinfo=UTC)
    expected = json.loads(result.stdout)
    for language in languages:
        provider = SimpleI18n(language, [LocaleConfig(language, language)])
        assert [
            provider.format_number(
                1324.055, minimum_fraction_digits=2, maximum_fraction_digits=2
            ),
            provider.format_number(0.251, style="percent"),
            provider.format_date(now, date_style="short", time_style="medium"),
            provider.format_date(now.timestamp() * 1000),
            provider.format_relative_time(now + timedelta(days=1), unit="day", now=now),
            provider.format_relative_time(
                now + timedelta(days=180), unit="quarter", now=now
            ),
            [
                get_plural_form(count, language)
                for count in (0, 1, 2, 3, 12, 1.0001, 2.125)
            ],
        ] == expected[language]
