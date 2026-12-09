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
from molecule_api.js_values import js_string
from molecule_api.logger import LEVELS, Logger, LogLevel, MessageLevel


class _DefaultInner(Enum):
    CONSOLE = auto()


def split_log_args(args: tuple[object, ...]) -> tuple[str, dict[str, object]]:
    """Return the Axiom message and structured fields without credential values."""
    words = []
    fields = {}
    errors = []
    extra = []
    for arg in args:
        if isinstance(arg, (str, int, float)):
            words.append(js_string(arg))
        elif isinstance(arg, Mapping):
            fields.update(arg)
        elif isinstance(arg, BaseException):
            errors.append(safe_value(arg))
        else:
            extra.append(arg)
    if len(errors) == 1:
        fields["error"] = errors[0]
        if not words and isinstance(errors[0], dict):
            words.append(str(errors[0]["type"]))
    elif errors:
        fields["errors"] = errors
    if extra:
        fields["args"] = extra
    sanitized = safe_value(fields)
    return " ".join(words), sanitized if isinstance(sanitized, dict) else {}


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
        message, fields = split_log_args(args)
        event: dict[str, object] = {"kind": "log", "level": level, "message": message}
        if fields:
            data: object = fields
            if self._fields_mode == "json":
                try:
                    data = encode_payload(data).decode()
                except (TypeError, ValueError):
                    data = "{}"
            event["fields"] = data
        self._ingest.ingest(event)

    async def flush(self) -> None:
        await self._ingest.flush()

    def stats(self) -> dict[str, int]:
        return self._ingest.stats()

    async def shutdown(self, *, deadline_ms: int = 5000) -> None:
        await self._ingest.shutdown(deadline_ms=deadline_ms)

    async def close(self) -> None:
        await self.shutdown()
