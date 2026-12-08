"""Configuration provider for an application's environment mapping."""

import os
import re
from collections.abc import MutableMapping, Sequence
from typing import Any

from molecule_api.config import (
    ConfigIssue,
    ConfigRule,
    ConfigValidation,
    parse_config_json,
    parse_config_number,
)
from molecule_api.i18n import I18n, interpolate
from molecule_api.js_values import JS_SPACE_CLASS, js_string
from molecule_api.locales import translations


_PATTERN_TOKEN = re.compile(
    r"\(\?<([A-Za-z_$][A-Za-z0-9_$]*)>|\\k<([A-Za-z_$][A-Za-z0-9_$]*)>|"
    r"(\[(?:\\[\s\S]|[^\]\\])*\])|(\\c[A-Za-z]|\\[\s\S])|[.$]"
)
_CLASS_ESCAPE = re.compile(r"\\c[A-Za-z]|\\[\s\S]")


def _utf16_units(value: str) -> str:
    encoded = value.encode("utf-16-be", "surrogatepass")
    return "".join(
        chr((high << 8) | low) for high, low in zip(encoded[::2], encoded[1::2])
    )


def _pattern_escape(token: str) -> str:
    if len(token) == 3 and token.startswith(r"\c"):
        return rf"\x{ord(token[2].upper()) % 32:02x}"
    letter = token[1]
    if letter.isascii() and letter.isalpha() and letter not in "dDsSwWbBfnrtvxu":
        return letter
    return token


def _character_class(token: str) -> str:
    negate = token.startswith("[^")
    contents = token[2:-1] if negate else token[1:-1]
    nonspace = False

    def replace(match: re.Match[str]) -> str:
        nonlocal nonspace
        if match[0] == r"\s":
            return JS_SPACE_CLASS
        if match[0] == r"\S":
            nonspace = True
            return ""
        if match[0] == r"\B":
            return "B"
        return _pattern_escape(match[0])

    body = _CLASS_ESCAPE.sub(replace, contents)
    if nonspace and negate:
        return f"(?=[{JS_SPACE_CLASS}])[^{body}]" if body else f"[{JS_SPACE_CLASS}]"
    if nonspace:
        non_whitespace = f"[^{JS_SPACE_CLASS}]"
        return f"(?:{non_whitespace}|[{body}])" if body else non_whitespace
    if not body:
        return r"[\s\S]" if negate else "(?!)"
    return f"[{'^' if negate else ''}{body}]"


def _config_pattern(pattern: str) -> re.Pattern[str]:
    """Apply JavaScript's unflagged regular-expression matching to env strings."""
    groups: dict[str, str] = {}

    def translate(match: re.Match[str]) -> str:
        name, reference, character_class, escaped = match.groups()
        if (key := name or reference) is not None:
            symbol = groups.setdefault(key, f"_env_group_{len(groups)}")
            return f"(?P<{symbol}>" if name is not None else f"(?P={symbol})"
        if character_class is not None:
            return _character_class(character_class)
        if escaped == r"\s":
            return f"[{JS_SPACE_CLASS}]"
        if escaped == r"\S":
            return f"[^{JS_SPACE_CLASS}]"
        if escaped is not None:
            return _pattern_escape(escaped)
        return r"\Z" if match[0] == "$" else r"[^\n\r\u2028\u2029]"

    return re.compile(_PATTERN_TOKEN.sub(translate, _utf16_units(pattern)), flags=re.ASCII)


class EnvConfig:
    """Use environment variables as strings and validate without logging values."""

    def __init__(
        self,
        environ: MutableMapping[str, str | None] | None = None,
        *,
        locale: I18n | None = None,
    ) -> None:
        self._env = os.environ if environ is None else environ
        self._locale = locale

    def set_default_config_locale(self, locale: I18n) -> None:
        if self._locale is None:
            self._locale = locale

    def _issue(self, rule: ConfigRule, kind: str, **values: object) -> ConfigIssue:
        key = f"config.error.{kind}"
        fallback = translations("@molecule/api-locales-config", "en")[key]
        values = {"key": rule.key, **values}
        text = (
            self._locale.translate(key, values, default=fallback)
            if self._locale is not None
            else interpolate(fallback, values)
        )
        return ConfigIssue(rule.key, text)

    def get(self, key: str, default: Any = None) -> Any:
        """Return a configured value or the supplied default."""
        value = self._env.get(key)
        return default if value is None else value

    def get_required(self, key: str) -> str:
        """Return a required value, keeping diagnostics limited to its key."""
        value = self._env.get(key)
        if value is None:
            raise KeyError(self._issue(ConfigRule(key), "required").message)
        return value

    def get_all(self) -> dict[str, str | None]:
        """Return a copy of the active environment mapping."""
        return dict(self._env)

    def has(self, key: str) -> bool:
        """Check whether a key is present even when it is an empty string."""
        return self._env.get(key) is not None

    def set(self, key: str, value: Any) -> None:
        """Set a string configuration value for this environment."""
        self._env[key] = js_string(value)

    def validate(self, rules: Sequence[ConfigRule]) -> ConfigValidation:
        """Report all schema violations while omitting the configured values."""
        errors: list[ConfigIssue] = []
        for rule in rules:
            value = self._env.get(rule.key)
            if value is None:
                if rule.required:
                    errors.append(self._issue(rule, "required"))
                continue
            if rule.type == "number":
                numeric = parse_config_number(value)
                if numeric is None:
                    errors.append(self._issue(rule, "mustBeNumber"))
                else:
                    if rule.minimum is not None and numeric < rule.minimum:
                        errors.append(self._issue(rule, "minValue", min=rule.minimum))
                    if rule.maximum is not None and numeric > rule.maximum:
                        errors.append(self._issue(rule, "maxValue", max=rule.maximum))
            if rule.type == "boolean" and value.lower() not in {
                "true",
                "false",
                "1",
                "0",
            }:
                errors.append(self._issue(rule, "mustBeBoolean"))
            if rule.type == "json":
                try:
                    parse_config_json(value)
                except (ValueError, RecursionError):
                    errors.append(self._issue(rule, "mustBeJson"))
            if rule.pattern and not _config_pattern(rule.pattern).search(_utf16_units(value)):
                errors.append(
                    self._issue(rule, "patternMismatch", pattern=rule.pattern)
                )
            if rule.choices is not None and value not in rule.choices:
                errors.append(
                    self._issue(
                        rule,
                        "invalidEnum",
                        values=", ".join(
                            "" if choice is None else js_string(choice)
                            for choice in rule.choices
                        ),
                    )
                )
        return ConfigValidation(not errors, tuple(errors))
