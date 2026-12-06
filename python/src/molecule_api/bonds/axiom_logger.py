"""Mirror structured log messages into an Axiom dataset."""

from collections.abc import Mapping
from enum import Enum, auto
from typing import Literal

from molecule_api.bonds.axiom_ingest import (
    AXIOM_SECRETS,
    AxiomIngester,
    AxiomOptions,
    stamped_options,
)
from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.bonds.structured_logging import FilteredLogger, safe_value
from molecule_api.logger import LEVELS, Logger, LogLevel, MessageLevel


class _DefaultInner(Enum):
    CONSOLE = auto()


def _split_log(args: tuple[object, ...]) -> tuple[str, dict[str, object]]:
    words = []
    fields = {}
    errors = []
    extra = []
    for arg in args:
        if isinstance(arg, bool):
            words.append(str(arg).lower())
        elif isinstance(arg, (str, int, float)):
            words.append(str(arg))
        elif isinstance(arg, Mapping):
            fields.update(arg)
        elif isinstance(arg, BaseException):
            errors.append(safe_value(arg))
        else:
            extra.append(arg)
    if len(errors) == 1:
        fields["error"] = errors[0]
    elif errors:
        fields["errors"] = errors
    if extra:
        fields["args"] = extra
    return " ".join(words), fields


class AxiomLogger(FilteredLogger):
    secret_definitions = AXIOM_SECRETS

    def __init__(
        self,
        options: AxiomOptions | None = None,
        *,
        inner: Logger | _DefaultInner | None = _DefaultInner.CONSOLE,
        level: LogLevel = "info",
        fields_mode: Literal["json", "object"] = "json",
        identity: Mapping[str, object] | None = None,
    ) -> None:
        super().__init__()
        self._inner = ConsoleLogger() if inner is _DefaultInner.CONSOLE else inner
        self._minimum = LEVELS[level]
        self._fields_mode = fields_mode
        self._ingest = AxiomIngester(stamped_options(options, identity or {}))

    @property
    def enabled(self) -> bool:
        return self._ingest.enabled

    async def start_application(self) -> None:
        self._ingest.start()

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        if self._inner is not None:
            getattr(self._inner, level)(*args)
        if not self.enabled or LEVELS[level] < self._minimum:
            return
        message, fields = _split_log(args)
        event: dict[str, object] = {"kind": "log", "level": level, "message": message}
        if fields:
            data = safe_value(fields)
            if self._fields_mode == "json":
                try:
                    data = encode_payload(data).decode()
                except (TypeError, ValueError):
                    data = "{}"
            event["fields"] = data
        self._ingest.ingest(event)

    async def flush(self) -> None:
        await self._ingest.flush()

    async def shutdown(self, *, deadline_ms: int = 5000) -> None:
        await self._ingest.shutdown(deadline_ms=deadline_ms)

    async def close(self) -> None:
        await self.shutdown()
