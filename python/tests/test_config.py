"""Verify environment configuration coercion and safe validation diagnostics."""

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.env_config import EnvConfig
from molecule_api.config import Config, ConfigRule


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
