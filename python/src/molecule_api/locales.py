"""Read the generated translation dictionaries by Molecule capability ID and locale."""

import json
import re
from collections.abc import Mapping
from functools import lru_cache
from importlib.resources import files
from types import MappingProxyType

_PACKAGE_ID = re.compile(r"@molecule/api-locales-([a-z0-9-]+)")


@lru_cache(maxsize=64)
def _catalog(package_id: str) -> dict:
    name = _PACKAGE_ID.fullmatch(package_id)
    if name is None:
        raise KeyError(package_id)
    resource = files("molecule_api").joinpath("locale_catalogs", f"{name[1]}.json")
    if not resource.is_file():
        raise KeyError(package_id)
    return json.loads(resource.read_text(encoding="utf-8"))


def available_locales(package_id: str) -> tuple[str, ...]:
    """List all language tags the corresponding TypeScript package exports."""
    return tuple(_catalog(package_id))


def translations(package_id: str, locale: str) -> Mapping[str, str]:
    """Read the immutable translations for an exact language tag."""
    return MappingProxyType(_catalog(package_id)[locale]["messages"])


def locale_module(package_id: str) -> Mapping[str, Mapping[str, str]]:
    """Return the dictionaries keyed by their exported TypeScript names, such as zhTW."""
    return MappingProxyType(
        {
            entry["export"]: MappingProxyType(entry["messages"])
            for entry in _catalog(package_id).values()
        }
    )
