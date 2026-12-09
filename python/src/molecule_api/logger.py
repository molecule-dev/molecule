"""Application-scoped logger selection and minimum-level filtering."""

import json
import logging
import os
from collections.abc import Mapping, Sequence
from datetime import datetime
from math import isfinite
from typing import Literal, Protocol, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "logger"
_LEVEL_KEY = "logger-level"
type LogLevel = Literal["trace", "debug", "info", "warn", "error", "silent"]
type MessageLevel = Literal["trace", "debug", "info", "warn", "error"]
LEVELS: dict[LogLevel, int] = {
    "trace": 10,
    "debug": 20,
    "info": 30,
    "warn": 40,
    "error": 50,
    "silent": 60,
}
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


def safe_log_value(value: object, depth: int = 0) -> object:
    """Normalize structured log arguments without leaking credential fields."""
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
            else safe_log_value(item, depth + 1)
            for name, item in value.items()
        }
    if isinstance(value, Sequence) and not isinstance(value, bytes):
        return [safe_log_value(item, depth + 1) for item in value]
    return {"type": type(value).__name__}


@runtime_checkable
class Logger(Protocol):
    def trace(self, *args: object) -> None: ...
    def debug(self, *args: object) -> None: ...
    def info(self, *args: object) -> None: ...
    def warn(self, *args: object) -> None: ...
    def error(self, *args: object) -> None: ...


@runtime_checkable
class LoggerAware(Protocol):
    def set_default_logger(self, logger: "Logs") -> None: ...


class _FallbackLogger:
    """Use Python's standard application log when no bond is selected."""

    def __init__(self) -> None:
        self._logger = logging.getLogger("molecule_api")

    def _emit(self, level: int, args: tuple[object, ...]) -> None:
        self._logger.log(
            level,
            "%s",
            " ".join(
                arg
                if isinstance(arg, str)
                else json.dumps(safe_log_value(arg), ensure_ascii=False)
                for arg in args
            ),
        )

    def trace(self, *args: object) -> None:
        self._emit(logging.DEBUG, args)

    def debug(self, *args: object) -> None:
        self._emit(logging.DEBUG, args)

    def info(self, *args: object) -> None:
        self._emit(logging.INFO, args)

    def warn(self, *args: object) -> None:
        self._emit(logging.WARNING, args)

    def error(self, *args: object) -> None:
        self._emit(logging.ERROR, args)


_FALLBACK: Logger = _FallbackLogger()


class Logs:
    """Forward each entry to the current provider after applying the app's gate."""

    def __init__(self, bonds: BondRegistry, *, gate_bound: bool = True) -> None:
        self.bonds = bonds
        self._gate_bound = gate_bound

    def set_logger(self, logger: Logger) -> None:
        self.bonds.bond(BOND_TYPE, logger)

    def has_logger(self) -> bool:
        provider = self.bonds.get(BOND_TYPE)
        return provider is not None and provider is not _FALLBACK

    def reset_logger(self) -> None:
        self.bonds.bond(BOND_TYPE, _FALLBACK)

    def set_level(self, level: LogLevel) -> None:
        if level not in LEVELS:
            raise ValueError(f"Unsupported log level {level!r}.")
        self.bonds.bond(_LEVEL_KEY, level)

    def get_level(self) -> LogLevel:
        level = self.bonds.get(_LEVEL_KEY)
        if level is None:
            initial = os.environ.get("LOG_LEVEL", "info").lower()
            level = initial if initial in LEVELS else "info"
            self.bonds.bond(_LEVEL_KEY, level)
        return level

    def allows(self, level: MessageLevel) -> bool:
        return LEVELS[level] >= LEVELS[self.get_level()]

    def _emit(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if not self._gate_bound:
            if self.has_logger():
                provider: object = self.bonds.require(BOND_TYPE)
                getattr(provider, level)(*args)
            elif LEVELS[level] >= LEVELS.get(
                os.getenv("LOG_LEVEL", "info").lower(), 30
            ):
                getattr(_FALLBACK, level)(*args)
            return
        if not self.allows(level):
            return
        provider = (
            self.bonds.require(BOND_TYPE, as_type=Logger)
            if self.has_logger()
            else _FALLBACK
        )
        getattr(provider, level)(*args)

    def trace(self, *args: object) -> None:
        self._emit("trace", args)

    def debug(self, *args: object) -> None:
        self._emit("debug", args)

    def info(self, *args: object) -> None:
        self._emit("info", args)

    def warn(self, *args: object) -> None:
        self._emit("warn", args)

    def error(self, *args: object) -> None:
        self._emit("error", args)
