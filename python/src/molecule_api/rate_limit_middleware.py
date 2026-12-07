"""ASGI rate limiting with response-based refunds."""

import logging

from starlette.datastructures import MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n
from molecule_api.rate_limit import (
    RateLimitOptions,
    RateLimitProvider,
    RateLimits,
    rate_limit_headers,
)

_LOG = logging.getLogger(__name__)


class RateLimitMiddleware:
    """Consume a token per caller, expose headers, and settle skipped responses."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        bonds: BondRegistry,
        options: RateLimitOptions | None = None,
    ) -> None:
        self.app = app
        self._options = options
        self._limits = RateLimits(bonds)
        self._locale = I18n(bonds)
        self._logger = bonds.get_logger()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        provider = self._limits.get_provider()
        options = self._options
        if options is not None:
            provider.configure(options)
        client = scope.get("client")
        key = client[0] if client else "unknown"
        result = await provider.consume(key)
        headers = rate_limit_headers(result)
        if not result.allowed:
            message = self._locale.translate(
                "rateLimit.error.tooManyRequests",
                default="Too many requests. Please try again later.",
            )
            await JSONResponse({"error": message}, 429, headers=headers)(
                scope, receive, send
            )
            return

        status = 0
        trailers = False
        settled = False

        async def send_and_settle(message: Message) -> None:
            nonlocal status, trailers, settled
            if message["type"] == "http.response.start":
                status = message["status"]
                trailers = message.get("trailers", False)
                response = MutableHeaders(scope=message)
                for name, value in headers.items():
                    response.setdefault(name, value)
            await send(message)
            complete = (
                message["type"] == "http.response.body"
                and not trailers
                and not message.get("more_body", False)
            ) or (
                message["type"] == "http.response.trailers"
                and not message.get("more_trailers", False)
            )
            if complete and not settled and options is not None:
                settled = True
                if (status >= 400 and options.skip_failed_requests) or (
                    0 < status < 400 and options.skip_successful_requests
                ):
                    await self._refund(provider, key)

        await self.app(scope, receive, send_and_settle)

    async def _refund(self, provider: RateLimitProvider, key: str) -> None:
        try:
            await provider.refund(key)
        except Exception as error:  # noqa: BLE001 - the response has already completed
            diagnostic = "Could not refund a skipped rate-limit request"
            try:
                self._logger.warn(diagnostic, {"errorType": type(error).__name__})  # noqa: G010 - use the Molecule logger protocol
            except Exception as sink_error:  # noqa: BLE001 - logging must remain best-effort
                _LOG.warning(
                    "%s (%s, log sink %s)",
                    diagnostic,
                    type(error).__name__,
                    type(sink_error).__name__,
                )
