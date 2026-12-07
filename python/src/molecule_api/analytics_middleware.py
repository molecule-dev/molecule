"""Record completed API requests through the active analytics bond."""

import logging
from dataclasses import dataclass
from time import monotonic_ns

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry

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
        self.analytics = Analytics(bonds)
        self.options = options if options is not None else AnalyticsMiddlewareOptions()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["path"] in self.options.exclude_paths
            or not self.analytics.has_provider()
        ):
            await self.app(scope, receive, send)
            return
        start = monotonic_ns()
        status = 0
        trailers = False
        completed: int | None = None

        async def track_response(message: Message) -> None:
            nonlocal completed, status, trailers
            await send(message)
            message_type = message["type"]
            if message_type == "http.response.start":
                status = message["status"]
                trailers = message.get("trailers", False)
            elif (
                message_type == "http.response.body"
                and not message.get("more_body", False)
                and not trailers
            ) or (
                message_type == "http.response.trailers"
                and not message.get("more_trailers", False)
            ):
                completed = monotonic_ns()

        try:
            await self.app(scope, receive, track_response)
        except Exception:
            if not status:
                await self._track(scope, 500, (monotonic_ns() - start) // 1_000_000)
            elif completed is not None:
                await self._track(scope, status, (completed - start) // 1_000_000)
            raise
        if completed is not None:
            await self._track(scope, status, (completed - start) // 1_000_000)

    async def _track(self, scope: Scope, status: int, duration_ms: int) -> None:
        route = getattr(scope.get("route"), "path", "<unmatched>")
        if route in self.options.exclude_paths:
            return
        try:
            await self.analytics.track(
                {
                    "name": "api.request",
                    "properties": {
                        "method": scope.get("method") or "UNKNOWN",
                        "path": route,
                        "status": status,
                        "duration_ms": duration_ms,
                    },
                }
            )
        except Exception as error:  # noqa: BLE001 - request analytics is best effort
            _log.debug("api.request analytics track failed (%s).", type(error).__name__)
