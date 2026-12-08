"""Pino-shaped records and child bindings for Python log destinations."""

import json
import os
import socket
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from time import time_ns
from typing import TextIO

from molecule_api.bonds.structured_logging import (
    FilteredLogger,
    color_log_text,
    format_log_message,
    safe_value,
)
from molecule_api.js_values import js_string
from molecule_api.logger import LEVELS, LogLevel, MessageLevel

_NO_MESSAGE = object()
_LEVEL_COLORS = {"trace": 90, "debug": 34, "info": 32, "warn": 33, "error": 31}
_PRETTY_INTERNAL = {"level", "time", "pid", "hostname", "name"}


def _record_arguments(args: tuple[object, ...]) -> tuple[object, dict[str, object]]:
    first, *rest = args
    if isinstance(first, str) and len(rest) == 1 and _is_log_object(rest[0]):
        return first, _fields(rest[0])
    if _is_log_object(first):
        return (format_log_message(tuple(rest)) if rest else _NO_MESSAGE), _fields(
            first
        )
    if not rest:
        return safe_value(first), {}
    return format_log_message(args), {}


def _is_log_object(value: object) -> bool:
    return isinstance(value, (Mapping, BaseException, list, tuple))


def _fields(value: object) -> dict[str, object]:
    if isinstance(value, BaseException):
        return {"err": safe_value(value)}
    if isinstance(value, Sequence):
        return {str(index): safe_value(item) for index, item in enumerate(value)}
    safe = safe_value(value)
    return safe if isinstance(safe, dict) else {}


def _pretty_line(record: dict[str, object], level: MessageLevel) -> str:
    timestamp = datetime.fromtimestamp(record["time"] / 1000, UTC)
    name = f" ({record['name']})" if record.get("name") else ""
    summary = f"[{timestamp:%H:%M:%S}] {color_log_text(level.upper(), _LEVEL_COLORS[level])}{name}:"
    fields = {
        key: value for key, value in record.items() if key not in _PRETTY_INTERNAL
    }
    message = fields.get("msg")
    if message is not None:
        summary += " " + color_log_text(js_string(fields.pop("msg")), 36)
    for key, value in fields.items():
        label = key if key in {"err", "error"} else color_log_text(key, 35)
        rendered = json.dumps(value, ensure_ascii=False, indent=2).replace(
            "\n", "\n    "
        )
        summary += f"\n    {label}: {rendered}"
    return summary


@dataclass(frozen=True)
class PinoTransport:
    destination: TextIO = field(repr=False)
    level: LogLevel = "trace"


class PinoLogger(FilteredLogger):
    def __init__(
        self,
        *,
        level: LogLevel = "trace",
        name: str | None = None,
        pretty: bool | None = False,
        destination: TextIO | None = None,
        transports: Sequence[PinoTransport] = (),
        bindings: Mapping[str, object] | None = None,
    ) -> None:
        super().__init__(level)
        self._name = name
        self._destination = destination
        self._pretty = pretty
        self._transports = tuple(transports)
        self._bindings = dict(bindings or {})

    def child(self, bindings: Mapping[str, object]) -> "PinoLogger":
        return PinoLogger(
            level=self.get_level(),
            name=self._name,
            pretty=self._pretty,
            destination=self._destination,
            transports=self._transports,
            bindings={**self._bindings, **bindings},
        )

    @classmethod
    def for_application(cls) -> "PinoLogger":
        return cls(pretty=None)

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if not args:
            return
        message, fields = _record_arguments(args)
        record = {
            **safe_value(self._bindings),
            **fields,
            "level": LEVELS[level],
            "time": time_ns() // 1_000_000,
            "pid": os.getpid(),
            "hostname": socket.gethostname(),
        }
        if self._name is not None:
            record["name"] = self._name
        if message is not _NO_MESSAGE:
            record["msg"] = message
        if self._pretty is None:
            self._pretty = os.getenv("NODE_ENV") != "production"
        if self._destination is None and self._pretty:
            print(_pretty_line(record, level), file=sys.stdout)
            return
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        if self._destination is not None or not self._transports:
            print(line, file=self._destination or sys.stdout)
            return
        for transport in self._transports:
            if LEVELS[level] >= LEVELS[transport.level]:
                print(line, file=transport.destination)
