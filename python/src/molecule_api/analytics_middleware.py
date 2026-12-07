"""Record completed API requests through the active analytics bond."""

import asyncio
import logging
from collections.abc import Callable
from dataclasses import dataclass
from time import monotonic_ns

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.bond import BondRegistry
from molecule_api.http import response_finished

_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class AnalyticsMiddlewareOptions:
    exclude_paths: tuple[str, ...] = ("/health",)


class RequestAnalyticsMiddleware:
    """Measure ASGI response completion with route templates and no query data."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        bonds: BondRegistry,
        options: AnalyticsMiddlewareOptions | None = None,
    ) -> None:
        self.app = app
        self.analytics = bonds.get_analytics()
        self.bonded_log = bonds.get_logger()
        self._pending: set[asyncio.Task[None]] = set()
        self.options = options if options is not None else AnalyticsMiddlewareOptions()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] in self.options.exclude_paths:
            await self.app(scope, receive, send)
            return
        start = monotonic_ns()
        status = 0
        trailers = False
        completed = False

        async def track_response(message: Message) -> None:
            nonlocal completed, status, trailers
            await send(message)
            message_type = message["type"]
            if message_type == "http.response.start":
                status = message["status"]
                trailers = message.get("trailers", False)
            elif not completed and response_finished(message, trailers):
                completed = True
                self._schedule(scope, status, (monotonic_ns() - start) // 1_000_000)

        try:
            await self.app(scope, receive, track_response)
        except Exception:
            if not status and not completed:
                self._schedule(scope, 500, (monotonic_ns() - start) // 1_000_000)
            raise

    def _schedule(self, scope: Scope, status: int, duration_ms: int) -> None:
        route = getattr(scope.get("route"), "path", "<unmatched>")
        if route in self.options.exclude_paths or not self.analytics.has_provider():
            return
        method = scope.get("method") or "UNKNOWN"
        task = asyncio.create_task(self._track(method, route, status, duration_ms))
        self._pending.add(task)
        task.add_done_callback(self._pending.discard)

    async def _track(
        self, method: str, route: str, status: int, duration_ms: int
    ) -> None:
        try:
            await self.analytics.track(
                {
                    "name": "api.request",
                    "properties": {
                        "method": method,
                        "path": route,
                        "status": status,
                        "duration_ms": duration_ms,
                    },
                }
            )
        except Exception as error:  # noqa: BLE001 - request analytics is best effort
            error_name = type(error).__name__
            if self.bonded_log.has_logger():
                try:
                    self.bonded_log.debug(
                        "api.request analytics track failed",
                        {"errorType": error_name, "method": method, "path": route},
                    )
                    return
                except Exception:  # noqa: BLE001, S110 - a sink cannot fail request telemetry
                    pass
            _log.debug("api.request analytics track failed (%s).", error_name)


def create_analytics_middleware(
    bonds: BondRegistry, options: AnalyticsMiddlewareOptions | None = None
) -> Callable[[ASGIApp], ASGIApp]:
    return lambda app: RequestAnalyticsMiddleware(app, bonds=bonds, options=options)
