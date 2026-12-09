"""Console-style log output with ordered arguments."""

import json
import sys
from typing import TextIO

from molecule_api.bonds.structured_logging import FilteredLogger, safe_value
from molecule_api.logger import LogLevel, MessageLevel


class ConsoleLogger(FilteredLogger):
    def __init__(
        self, *, level: LogLevel = "trace", stream: TextIO | None = None
    ) -> None:
        super().__init__(level)
        self._stream = stream

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        destination = self._stream or (
            sys.stderr if level in {"warn", "error"} else sys.stdout
        )
        parts = [
            arg
            if isinstance(arg, str)
            else json.dumps(safe_value(arg), ensure_ascii=False)
            for arg in args
        ]
        print(*parts, file=destination)
