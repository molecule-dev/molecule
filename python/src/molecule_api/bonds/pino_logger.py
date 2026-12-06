"""Pino-shaped records and child bindings for Python log destinations."""

import json
import os
import socket
import sys
from collections.abc import Mapping
from datetime import datetime
from time import time_ns
from typing import TextIO

from molecule_api.bonds.structured_logging import (
    FilteredLogger,
    safe_value,
    split_arguments,
)
from molecule_api.logger import LEVELS, LogLevel, MessageLevel


class PinoLogger(FilteredLogger):
    def __init__(
        self,
        *,
        level: LogLevel = "trace",
        name: str | None = None,
        pretty: bool = False,
        destination: TextIO | None = None,
        bindings: Mapping[str, object] | None = None,
    ) -> None:
        super().__init__(level)
        self._name = name
        self._destination = destination
        self._pretty = pretty and destination is None
        self._bindings = dict(bindings or {})

    def child(self, bindings: Mapping[str, object]) -> "PinoLogger":
        return PinoLogger(
            level=self.get_level(),
            name=self._name,
            pretty=self._pretty,
            destination=self._destination,
            bindings={**self._bindings, **bindings},
        )

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if not args:
            return
        message, fields = split_arguments(args)
        if errors := fields.pop("errors", []):
            fields.setdefault("err", errors[0] if len(errors) == 1 else errors)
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
        if message:
            record["msg"] = message
        if self._pretty:
            record.pop("pid")
            record.pop("hostname")
            line = f"{datetime.now().astimezone():%H:%M:%S} {level.upper()} {message} {json.dumps(record, ensure_ascii=False)}"
        else:
            line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        print(line, file=self._destination or sys.stdout)
