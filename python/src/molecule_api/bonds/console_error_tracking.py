"""Structured local error reporting with a portable severity mapping."""

from uuid import uuid4

from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.bonds.error_tracking_context import ErrorScope
from molecule_api.error_tracking import ErrorContext, ErrorLevel, ErrorUser
from molecule_api.logger import Logger, Logs

_SEVERITY = {
    "fatal": "error",
    "error": "error",
    "warning": "warn",
    "info": "info",
    "debug": "debug",
}


class ConsoleErrorTracking:
    def __init__(self, logger: Logger | None = None) -> None:
        self._override = logger
        self._default: Logs | None = None
        self._fallback = ConsoleLogger()
        self._scope = ErrorScope()

    def set_default_logger(self, logger: Logs) -> None:
        self._default = logger

    def _logger(self) -> Logger:
        if self._override is not None:
            return self._override
        if self._default is not None and self._default.has_logger():
            return self._default
        return self._fallback

    def set_user(self, user: ErrorUser | None) -> None:
        self._scope.set_user(user)

    def capture_exception(
        self, error: object, context: ErrorContext | None = None
    ) -> str:
        event_id = str(uuid4())
        self._logger().error(
            "error-tracking: exception captured",
            {
                **self._scope.fields(context),
                "eventId": event_id,
                "error": {"type": type(error).__name__},
            },
        )
        return event_id

    def capture_message(
        self,
        message: str,
        level: ErrorLevel = "info",
        context: ErrorContext | None = None,
    ) -> str:
        event_id = str(uuid4())
        getattr(self._logger(), _SEVERITY[level])(
            "error-tracking: message captured",
            {
                **self._scope.fields(context),
                "eventId": event_id,
                "message": message,
                "level": level,
            },
        )
        return event_id

    async def flush(self, timeout_ms: int | None = None) -> bool:
        return True
