"""Named console logger with an independently adjustable minimum level."""

from typing import TextIO

from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.logger import LogLevel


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
