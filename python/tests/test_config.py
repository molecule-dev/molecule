"""Verify environment configuration coercion and safe validation diagnostics."""

import json
import shutil
import subprocess
from dataclasses import asdict
from pathlib import Path

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.env_config import EnvConfig
from molecule_api.config import Config, ConfigRule
from molecule_api.i18n import I18n, interpolate
from molecule_api.locales import translations


def test_environment_config_facade_and_type_coercion():
    provider = EnvConfig(
        {
            "NUMBER": "0x20",
            "EMPTY": "",
            "BOOL": "yes",
            "DATA": '{"answer":42}',
            "BAD": "NaN",
        }
    )
    config = Config(BondRegistry())
    assert not config.has_provider()
    config.set_provider(provider)
    assert config.has_provider()
    assert config.get_string("MISSING", "fallback") == "fallback"
    assert config.get_number("NUMBER") == 32
    assert config.get_number("EMPTY") == 0
    assert config.get_boolean("BOOL") is True
    assert config.get_json("DATA") == {"answer": 42}
    assert config.get_json("BAD", {}) == {}
    assert config.get_required("EMPTY") == ""
    with pytest.raises(KeyError):
        config.get_required("MISSING")
    provider.set("BOOL", False)
    assert config.has("BOOL") and config.get_boolean("BOOL") is False
    provider.get_all()["NUMBER"] = "mutated"
    assert config.get_number("NUMBER") == 32


def test_config_validation_accumulates_errors_without_secret_values():
    private = "a-private-value"
    config = EnvConfig({"KEY": private, "NUMBER": "70", "BOOL": "yes", "JSON": "NaN"})
    invalid = config.validate(
        [
            ConfigRule("KEY", secret=True, pattern="^allowed$", choices=("allowed",)),
            ConfigRule("MISSING", required=True),
            ConfigRule("NUMBER", type="number", maximum=50),
            ConfigRule("BOOL", type="boolean"),
            ConfigRule("JSON", type="json"),
        ]
    )
    assert not invalid.valid
    assert [issue.key for issue in invalid.errors] == [
        "KEY",
        "KEY",
        "MISSING",
        "NUMBER",
        "BOOL",
        "JSON",
    ]
    assert private not in repr(invalid)
    assert config.validate([ConfigRule("NUMBER", type="number", minimum=50)]).valid


def test_environment_configuration_localizes_errors_through_its_registry():
    locale = I18n(BondRegistry())
    messages = translations("@molecule/api-locales-config", "es")
    locale.add_translations("es", messages)
    locale.set_locale("es")
    supplied = {"EMPTY": "", "UNDEFINED": None, "NUMBER": "invalid"}
    provider = EnvConfig(supplied, locale=locale)

    assert not provider.has("UNDEFINED")
    assert provider.get("UNDEFINED", "fallback") == "fallback"
    assert provider.has("EMPTY") and provider.get_required("EMPTY") == ""
    assert provider.get_all() == supplied
    with pytest.raises(KeyError) as missing:
        provider.get_required("UNDEFINED")
    assert missing.value.args[0] == interpolate(
        messages["config.error.required"], {"key": "UNDEFINED"}
    )
    report = provider.validate([ConfigRule("NUMBER", type="number")])
    assert report.errors[0].message == interpolate(
        messages["config.error.mustBeNumber"], {"key": "NUMBER"}
    )
    provider.set("UNDEFINED", None)
    assert provider.has("UNDEFINED") and provider.get("UNDEFINED") == "null"


def test_environment_binding_stringification_and_validation_match_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/config/env/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original environment configuration bond are required")
    supplied = {
        "OBJECT": {"nested": True},
        "ARRAY": ["a", None, [False, 12.0], {"key": 3}],
        "NULL": None,
        "THRESHOLD": 1e21,
        "FRACTION": 1e-7,
        "DECIMAL": 1e-6,
        "NUMBER": "0x20",
        "BOOLEAN": "false ",
        "JSON": "NaN",
        "ASCII_ONLY": "țestad",
        "NBSP": "\u00a0",
        "SURROGATES": "🗨",
        "DOT_LINE": "\r",
        "TRAILING_LINE": "line\n",
        "NAMED": "onetwoone",
        "CONTROL": "\x01",
        "IDENTITY": "q",
        "LOOKBEHIND": "aaab",
        "OPTIONAL_GROUP": "ac",
        "UNICODE_GROUP": "oneone",
        "LONE_SURROGATE": "\ud800",
    }
    schema = [
        {"key": "MISSING", "required": True},
        {"key": "NUMBER", "type": "number", "min": 33.0, "max": 31.0},
        {"key": "BOOLEAN", "type": "boolean"},
        {"key": "JSON", "type": "json"},
        {"key": "OBJECT", "pattern": "^allowed$", "enum": [False, 3.0, None]},
        {"key": "DECIMAL", "type": "number", "min": 0.0},
        {"key": "ASCII_ONLY", "pattern": r"^\w+$"},
        {"key": "NBSP", "pattern": r"^\s$"},
        {"key": "NBSP", "pattern": r"^[\S]$"},
        {"key": "NBSP", "pattern": r"^[^\S]$"},
        {"key": "SURROGATES", "pattern": r"^..$"},
        {"key": "SURROGATES", "pattern": r"^.$"},
        {"key": "DOT_LINE", "pattern": r"^.$"},
        {"key": "DOT_LINE", "pattern": r"^[^]$"},
        {"key": "TRAILING_LINE", "pattern": r"^line$"},
        {"key": "NAMED", "pattern": r"^(?<part>one)two\k<part>$"},
        {"key": "CONTROL", "pattern": r"^\cA$"},
        {"key": "IDENTITY", "pattern": r"^\q$"},
        {"key": "LOOKBEHIND", "pattern": r"(?<=a+)b$"},
        {"key": "LOOKBEHIND", "pattern": r"(?<!a+)b$"},
        {"key": "OPTIONAL_GROUP", "pattern": r"^(a|(b))\2c$"},
        {"key": "UNICODE_GROUP", "pattern": r"^(?<élève>one)\k<élève>$"},
        {"key": "LONE_SURROGATE", "pattern": r"^[\uD800-\uDBFF]$"},
        {"key": "OBJECT", "pattern": r"(?<=[a-z]{2,6}\s)[A-Z][a-z]+\]$"},
    ]
    oracle = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        registerHooks({ resolve(name, context, next) {
          return name === '@molecule/api-i18n'
            ? next('data:text/javascript,' + encodeURIComponent(`
                export const t = (_key, values, options) => options.defaultValue.replace(
                  /[{][{]([A-Za-z]+)[}][}]/g, (_, name) => values[name]);
              `), context)
            : next(name, context);
        }});
        const { supplied, schema } = JSON.parse(readFileSync(0, 'utf8'));
        const { createProvider } = await import(process.argv[1]);
        const provider = createProvider({ EMPTY: '' });
        for (const [key, value] of Object.entries(supplied)) provider.set(key, value);
        let invalidPattern = false;
        try { provider.validate([{ key: 'EMPTY', pattern: '[' }]); }
        catch (error) { invalidPattern = error instanceof SyntaxError; }
        console.log(JSON.stringify({ all: provider.getAll(), empty: provider.getRequired('EMPTY'),
          missing: provider.has('MISSING'), fallback: provider.get('MISSING', false),
          validation: provider.validate(schema), invalidPattern }));
        """,
            source.as_uri(),
        ],
        input=json.dumps({"supplied": supplied, "schema": schema}),
        env={},
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    provider = EnvConfig({"EMPTY": ""})
    for key, value in supplied.items():
        provider.set(key, value)
    rules = [
        ConfigRule(
            **{
                {"min": "minimum", "max": "maximum", "enum": "choices"}.get(
                    key, key
                ): value
                for key, value in rule.items()
            }
        )
        for rule in schema
    ]
    expected = json.loads(oracle.stdout)
    assert expected.pop("invalidPattern")
    with pytest.raises(ValueError, match="Invalid configuration schema pattern"):
        provider.validate([ConfigRule("EMPTY", pattern="[")])
    assert {
        "all": provider.get_all(),
        "empty": provider.get_required("EMPTY"),
        "missing": provider.has("MISSING"),
        "fallback": provider.get("MISSING", False),
        "validation": asdict(provider.validate(rules)),
    } == {
        **expected,
        "validation": {
            **expected["validation"],
            "errors": tuple(expected["validation"]["errors"]),
            "warnings": tuple(expected["validation"]["warnings"]),
        },
    }
