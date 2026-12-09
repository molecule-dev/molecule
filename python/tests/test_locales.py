"""Exercise every generated locale export through the Python distribution."""

import json
from importlib.resources import files
from pathlib import Path

import pytest

from molecule_api.locales import available_locales, locale_module, translations


def test_every_public_locale_package_is_loadable():
    inventory = json.loads(
        (Path(__file__).parents[1] / "parity.json").read_text(encoding="utf-8")
    )["packages"]
    packages = {
        name for name, metadata in inventory.items() if metadata["group"] == "locales"
    }
    generated = {
        "@molecule/api-locales-" + file.name.removesuffix(".json")
        for file in files("molecule_api").joinpath("locale_catalogs").iterdir()
    }
    assert generated == packages
    for package in packages:
        tags = available_locales(package)
        module = locale_module(package)
        assert "en" in tags
        assert len(module) == len(tags)
        assert all(translations(package, tag) for tag in tags)


def test_language_aliases_and_messages_are_preserved():
    package = "@molecule/api-locales-user"
    assert locale_module(package)["zhTW"] == translations(package, "zh-TW")
    assert (
        translations(package, "en")["user.notification.newLoginBody"]
        == "New login from {{deviceName}}."
    )
    assert (
        translations(package, "es")["user.error.invalidCredentials"]
        != translations(package, "en")["user.error.invalidCredentials"]
    )
    with pytest.raises(KeyError):
        translations(package, "unknown")
    with pytest.raises(KeyError):
        translations("@molecule/api-not-a-locale", "en")
    with pytest.raises(TypeError):
        translations(package, "en")["user.error.invalidCredentials"] = "changed"
