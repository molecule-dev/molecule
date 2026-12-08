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
from molecule_api.js_values import js_string
from molecule_api.locales import translations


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
            if rule.pattern and not re.search(rule.pattern, value):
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
