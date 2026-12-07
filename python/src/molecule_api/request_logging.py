"""Structured request logging for completed ASGI responses."""

import logging
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.bond import BondRegistry

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RequestLogOptions:
    """Provide optional fields through an application-owned resolver."""

    exclude_paths: tuple[str, ...] = ("/health",)
    base_fields: Mapping[str, object] = field(default_factory=dict)
    resolve_fields: Callable[[Scope, int], Mapping[str, object]] | None = None


class RequestLoggingMiddleware:
    """Log the route and status after the ASGI response has finished."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        options: RequestLogOptions | None = None,
        bonds: BondRegistry | None = None,
    ) -> None:
        self.app = app
        self.options = options or RequestLogOptions()
        self.bonds = bonds
        self.bonded_log = bonds.get_logger() if bonds is not None else None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] in self.options.exclude_paths:
            await self.app(scope, receive, send)
            return
        start = time.monotonic_ns()
        status = 0
        trailers = False

        async def send_and_log(message: Message) -> None:
            nonlocal status, trailers
            await send(message)
            if message["type"] == "http.response.start":
                status = message["status"]
                trailers = message.get("trailers", False)
            if (
                message["type"] == "http.response.body"
                and not message.get("more_body", False)
                and not trailers
            ) or (
                message["type"] == "http.response.trailers"
                and not message.get("more_trailers", False)
            ):
                self._log(scope, status, (time.monotonic_ns() - start) // 1_000_000)

        await self.app(scope, receive, send_and_log)

    def _log(self, scope: Scope, status: int, duration_ms: int) -> None:
        fields = {
            "event": "http.request",
            "method": scope.get("method", "UNKNOWN"),
            "path": getattr(scope.get("route"), "path", "<unmatched>"),
            "status": status,
            "duration_ms": duration_ms,
            **self.options.base_fields,
        }
        if self.options.resolve_fields is not None:
            try:
                fields.update(self.options.resolve_fields(scope, status))
            except Exception:  # noqa: BLE001, S110 - a custom resolver cannot suppress the base record
                pass
        level = (
            logging.ERROR
            if status >= 500
            else logging.WARNING
            if status >= 400
            else logging.INFO
        )
        if (
            self.bonded_log is not None
            and self.bonds is not None
            and self.bonds.is_bonded("logger")
        ):
            methods = {
                logging.ERROR: self.bonded_log.error,
                logging.WARNING: self.bonded_log.warn,
                logging.INFO: self.bonded_log.info,
            }
            try:
                methods[level]("http.request", fields)
                return
            except Exception:  # noqa: BLE001, S110 - a failed sink falls back to the standard log
                pass
        logger.log(level, "http.request", extra={"request_fields": fields})


def create_request_logging_middleware(
    options: RequestLogOptions | None = None, *, bonds: BondRegistry | None = None
) -> Callable[[ASGIApp], ASGIApp]:
    return lambda app: RequestLoggingMiddleware(app, options=options, bonds=bonds)
