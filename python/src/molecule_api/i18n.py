"""Language contracts and provider-independent translation helpers."""

import re
from collections.abc import Mapping
from datetime import date
from typing import Protocol, runtime_checkable

_PLACEHOLDER = re.compile(r"\{\{\s*(\w+)\s*\}\}", re.ASCII)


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
            return value.strftime("%x")
        return "null" if value is None else str(value)

    return _PLACEHOLDER.sub(substitute, text)
