"""Portable log argument normalization and structured credential redaction."""

import json
import re

from molecule_api.js_values import js_number, js_string, js_trim

from molecule_api.logger import LEVELS, LogLevel, MessageLevel
from molecule_api.logger import safe_log_value as safe_value


_NO_ARGUMENT = object()
_PLACEHOLDER = re.compile(r"%[%sdifjoOc]")
_IDENTIFIER = re.compile(r"[A-Za-z_$][\w$]*", flags=re.ASCII)
_FLOAT = re.compile(r"[+-]?(?:Infinity|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)")


def color_log_text(value: str, code: int) -> str:
    return f"\033[{code}m{value}\033[39m" if value else ""


def _inspect(value: object, *, quote: bool = False) -> str:
    if isinstance(value, dict):
        entries = ", ".join(
            f"{key if _IDENTIFIER.fullmatch(key) else repr(key)}: {_inspect(item, quote=True)}"
            for key, item in value.items()
        )
        return "{ " + entries + " }" if entries else "{}"
    if isinstance(value, list):
        return (
            "[ " + ", ".join(_inspect(item, quote=True) for item in value) + " ]"
            if value
            else "[]"
        )
    if isinstance(value, str) and quote:
        return repr(value)
    return js_string(value)


def format_log_message(args: tuple[object, ...]) -> str:
    template, *values = map(safe_value, args)
    if not isinstance(template, str) or not values:
        return " ".join(_inspect(value) for value in (template, *values))
    remaining = iter(values)

    def render(match: re.Match[str]) -> str:
        symbol = match[0][1]
        if symbol == "%":
            return "%"
        value = next(remaining, _NO_ARGUMENT)
        if value is _NO_ARGUMENT:
            return match[0]
        if symbol == "c":
            return ""
        if symbol == "d":
            return js_string(js_number(value))
        if symbol == "i":
            text = js_trim(js_string(value))
            digits = re.match(r"[+-]?(?:0[xX][0-9A-Fa-f]+|[0-9]+)", text)
            if digits is None:
                return "NaN"
            number = digits[0]
            return str(int(number, 16 if "x" in number.lower() else 10))
        if symbol == "f":
            digits = _FLOAT.match(js_trim(js_string(value)))
            return js_string(float(digits[0])) if digits else "NaN"
        if symbol == "j":
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        return _inspect(value)

    message = _PLACEHOLDER.sub(render, template)
    return " ".join([message, *(_inspect(value) for value in remaining)])


class FilteredLogger:
    """Filter portable levels in front of one output implementation."""

    def __init__(self, level: LogLevel = "trace") -> None:
        self.set_level(level)

    def set_level(self, level: LogLevel) -> None:
        if level not in LEVELS:
            raise ValueError(f"Unsupported log level {level!r}.")
        self._level = level

    def get_level(self) -> LogLevel:
        return self._level

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        raise NotImplementedError

    def _write(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if LEVELS[level] >= LEVELS[self._level]:
            self._output(level, args)

    def trace(self, *args: object) -> None:
        self._write("trace", args)

    def debug(self, *args: object) -> None:
        self._write("debug", args)

    def info(self, *args: object) -> None:
        self._write("info", args)

    def warn(self, *args: object) -> None:
        self._write("warn", args)

    def error(self, *args: object) -> None:
        self._write("error", args)
