"""Named console logger with an independently adjustable minimum level."""

import json
import sys
from threading import Lock
from traceback import extract_stack
from typing import TextIO

from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.logger import LEVELS, LogLevel, MessageLevel, safe_log_value

LEVEL_MAP = {level: rank for rank, level in enumerate(LEVELS)}


class LoglevelLogger(ConsoleLogger):
    def __init__(
        self,
        name: str = "molecule",
        *,
        level: LogLevel = "trace",
        stream: TextIO | None = None,
    ) -> None:
        super().__init__(level=level, stream=stream)
        self.name = name

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if level != "trace":
            super()._output(level, args)
            return
        stream = self._stream or sys.stderr
        parts = (
            arg
            if isinstance(arg, str)
            else json.dumps(safe_log_value(arg), ensure_ascii=False)
            for arg in args
        )
        print("Trace:", *parts, file=stream)
        for frame in reversed(extract_stack()[:-3]):
            print(f"    at {frame.name} ({frame.filename}:{frame.lineno})", file=stream)


log = LoglevelLogger()
loglevel = log
_named_loggers = {log.name: log}
_lock = Lock()


def set_level(level: LogLevel) -> None:
    """Set the threshold of the default named logger."""
    log.set_level(level)


def get_level() -> LogLevel:
    """Read the threshold of the default named logger."""
    return log.get_level()


def create_logger(
    name: str = "molecule", *, level: LogLevel = "trace"
) -> LoglevelLogger:
    """Reuse a named logger and apply the requested bond-side threshold."""
    with _lock:
        instance = _named_loggers.get(name)
        if instance is None:
            instance = LoglevelLogger(name=name, level=level)
            _named_loggers[name] = instance
        else:
            instance.set_level(level)
        return instance
