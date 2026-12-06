"""Portable log argument normalization and structured credential redaction."""

from collections.abc import Mapping, Sequence
from datetime import datetime
from math import isfinite

from molecule_api.logger import LEVELS, LogLevel, MessageLevel

_PRIVATE = {
    "authorization",
    "apikey",
    "authtoken",
    "accesstoken",
    "refreshtoken",
    "cookie",
    "setcookie",
    "password",
    "secret",
    "clientsecret",
    "privatekey",
    "token",
    "xapikey",
    "xauthtoken",
}


def safe_value(value: object, depth: int = 0) -> object:
    if isinstance(value, float) and not isfinite(value):
        return None
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, datetime):
        return value.isoformat()
    if depth >= 12:
        return "[omitted]"
    if isinstance(value, Mapping):
        return {
            str(name): "[redacted]"
            if str(name).translate(str.maketrans("", "", "_- ")).lower() in _PRIVATE
            else safe_value(item, depth + 1)
            for name, item in value.items()
        }
    if isinstance(value, Sequence) and not isinstance(value, bytes):
        return [safe_value(item, depth + 1) for item in value]
    return {"type": type(value).__name__}


def split_arguments(args: tuple[object, ...]) -> tuple[str, dict[str, object]]:
    words = []
    fields = {}
    extra = []
    errors = []
    for arg in args:
        if isinstance(arg, str):
            words.append(arg)
        elif isinstance(arg, Mapping):
            fields.update(safe_value(arg))
        elif isinstance(arg, BaseException):
            errors.append(safe_value(arg))
        else:
            extra.append(safe_value(arg))
    if errors:
        fields["errors"] = errors
    if extra:
        fields["extra"] = extra
    return " ".join(words), fields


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
