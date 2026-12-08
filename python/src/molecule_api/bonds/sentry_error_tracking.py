"""Send bounded, credential-safe error report envelopes to Sentry."""

import asyncio
import logging
import os
import re
from collections import deque
from contextvars import ContextVar
from dataclasses import dataclass, field
from math import isfinite
from pathlib import PurePath
from random import random
from threading import Lock
from time import time
from traceback import walk_tb
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import uuid4

import httpx
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.analytics import analytics_time
from molecule_api.bonds.error_tracking_context import ErrorScope
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.error_tracking import ErrorContext, ErrorLevel, ErrorUser
from molecule_api.js_values import js_number
from molecule_api.secrets import SecretDefinition

_logger = logging.getLogger(__name__)
_TRACE_HEADER = re.compile(rb"([a-f0-9]{32})-([a-f0-9]{16})(?:-([01]))?")
_TRACE_CONTEXT: ContextVar[dict[str, object] | None] = ContextVar(
    "sentry_request_trace", default=None
)
_HTTP_TRACE_STATUS = {
    400: "invalid_argument",
    401: "unauthenticated",
    403: "permission_denied",
    404: "not_found",
    409: "already_exists",
    412: "failed_precondition",
    429: "resource_exhausted",
    499: "cancelled",
    501: "unimplemented",
    503: "unavailable",
    504: "deadline_exceeded",
}


@dataclass(frozen=True)
class _Destination:
    url: str = field(repr=False)
    auth: str = field(repr=False)


def _destination(dsn: str) -> _Destination:
    parts = urlsplit(dsn)
    prefix, _, project = parts.path.rstrip("/").rpartition("/")
    if (
        parts.scheme not in {"http", "https"}
        or not parts.hostname
        or not parts.username
        or not project.isascii()
        or not project.isdecimal()
    ):
        raise ValueError("Invalid Sentry DSN.")
    netloc = parts.netloc.rsplit("@", 1)[-1]
    auth = f"Sentry sentry_version=7, sentry_client=molecule-python/0.1.0, sentry_key={unquote(parts.username)}"
    if parts.password:
        auth += f", sentry_secret={unquote(parts.password)}"
    return _Destination(
        urlunsplit((parts.scheme, netloc, f"{prefix}/api/{project}/envelope/", "", "")),
        auth,
    )


class SentryErrorTracking:
    secret_definitions = (
        SecretDefinition(
            "SENTRY_DSN",
            "Sentry client DSN.",
            help_url="https://sentry.io/settings/projects/",
        ),
        SecretDefinition(
            "SENTRY_ENVIRONMENT", "Sentry environment name.", required=False
        ),
        SecretDefinition(
            "SENTRY_RELEASE", "Sentry release identifier.", required=False
        ),
        SecretDefinition(
            "SENTRY_TRACES_SAMPLE_RATE",
            "Sentry transaction sample rate from 0 to 1.",
            required=False,
        ),
    )

    def __init__(self, dsn: str | None = None, *, timeout: float = 5) -> None:
        self._dsn = dsn
        self._target: _Destination | None = None
        self._sample_rate: float | None = None
        self._scope = ErrorScope()
        self._http = PrivateEndpoint(timeout)
        self._queue: deque[bytes] = deque(maxlen=1000)
        self._lock = Lock()
        self._send_lock = asyncio.Lock()
        self._wake = asyncio.Event()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._worker: asyncio.Task[None] | None = None
        self._closed = False
        self._failed = False

    def _configured(self) -> bool:
        if self._target is not None:
            return True
        dsn = os.environ.get("SENTRY_DSN") if self._dsn is None else self._dsn
        if not dsn:
            return False
        try:
            target = _destination(dsn)
        except ValueError:
            return False
        raw = os.getenv("SENTRY_TRACES_SAMPLE_RATE")
        if raw:
            rate = js_number(raw)
            if isfinite(rate) and 0 <= rate <= 1:
                self._sample_rate = rate
            else:
                _logger.warning(
                    "SENTRY_TRACES_SAMPLE_RATE must be between 0 and 1. Tracing is disabled."
                )
        self._target = target
        return True

    def _start(self) -> None:
        with self._lock:
            if self._worker is None and not self._closed:
                self._loop = asyncio.get_running_loop()
                self._worker = self._loop.create_task(self._run())
                if self._queue:
                    self._wake.set()

    async def start_application(self) -> None:
        if self._configured():
            self._start()

    def set_user(self, user: ErrorUser | None) -> None:
        if self._configured():
            self._scope.set_user(user)

    def _event(
        self, level: ErrorLevel, context: ErrorContext | None
    ) -> dict[str, object]:
        fields = self._scope.fields(context)
        existing_extra = fields.pop("extra", {})
        extra = dict(existing_extra) if isinstance(existing_extra, dict) else {}
        if request := fields.pop("request", None):
            extra["request"] = request
        if extra:
            fields["extra"] = extra
        user = fields.get("user")
        if isinstance(user, dict) and "ipAddress" in user:
            user["ip_address"] = user.pop("ipAddress")
        event: dict[str, object] = {
            **fields,
            "level": level,
            "platform": "python",
            "timestamp": analytics_time(),
            "environment": os.environ.get("SENTRY_ENVIRONMENT")
            or os.environ.get("NODE_ENV")
            or "production",
        }
        if release := os.environ.get("SENTRY_RELEASE"):
            event["release"] = release
        if trace := _TRACE_CONTEXT.get():
            event["contexts"] = {"trace": trace}
        return event

    def _queue_event(
        self, event: dict[str, object], *, kind: str = "event"
    ) -> str | None:
        event_id = uuid4().hex
        data = encode_payload({**event, "event_id": event_id})
        envelope = b"\n".join(
            (
                encode_payload({"event_id": event_id, "sent_at": analytics_time()}),
                encode_payload({"type": kind, "length": len(data)}),
                data,
                b"",
            )
        )
        with self._lock:
            if (
                self._closed
                or len(self._queue) == self._queue.maxlen
                or len(envelope) > 200_000
            ):
                return None
            self._queue.append(envelope)
        try:
            if self._loop is None:
                self._start()
            if self._loop is not None:
                self._loop.call_soon_threadsafe(self._wake.set)
        except RuntimeError:
            # Captures outside an event loop are delivered by the next flush.
            pass
        return event_id

    def wrap(self, app: ASGIApp) -> ASGIApp:
        async def trace_request(scope: Scope, receive: Receive, send: Send) -> None:
            if (
                scope["type"] != "http"
                or not self._configured()
                or self._sample_rate is None
            ):
                await app(scope, receive, send)
                return
            trace = self._trace(scope, self._sample_rate)
            if trace is None:
                await app(scope, receive, send)
                return
            started = time()
            status = 500
            token = _TRACE_CONTEXT.set(trace)

            async def observe(message: Message) -> None:
                nonlocal status
                if message["type"] == "http.response.start":
                    status = message["status"]
                await send(message)

            try:
                await app(scope, receive, observe)
            finally:
                try:
                    self._record_trace(scope, started, status, trace)
                except Exception as error:
                    _logger.debug(
                        "Sentry transaction capture failed (%s).", type(error).__name__
                    )
                finally:
                    _TRACE_CONTEXT.reset(token)

        return trace_request

    @staticmethod
    def _trace(scope: Scope, rate: float) -> dict[str, object] | None:
        value = next(
            (
                value
                for name, value in scope.get("headers", [])
                if name.lower() == b"sentry-trace"
            ),
            b"",
        )
        parent = _TRACE_HEADER.fullmatch(value)
        decision = parent[3] if parent is not None else None
        if decision == b"0" or (decision is None and random() >= rate):
            return None
        trace: dict[str, object] = {
            "trace_id": parent[1].decode() if parent is not None else uuid4().hex,
            "span_id": uuid4().hex[:16],
            "op": "http.server",
        }
        if parent is not None:
            trace["parent_span_id"] = parent[2].decode()
        return trace

    def _record_trace(
        self, scope: Scope, started: float, status: int, trace: dict[str, object]
    ) -> None:
        route = getattr(scope.get("route"), "path", None)
        method = scope["method"]
        transaction = f"{method} {route}" if route else method
        trace_status = _HTTP_TRACE_STATUS.get(
            status,
            (
                "internal_error"
                if status >= 500
                else "unknown_error" if status >= 400 else "ok"
            ),
        )
        self._queue_event(
            {
                **self._event("info", None),
                "type": "transaction",
                "transaction": transaction,
                "transaction_info": {"source": "route" if route else "custom"},
                "start_timestamp": started,
                "timestamp": time(),
                "spans": [],
                "contexts": {
                    "trace": {
                        **trace,
                        "status": trace_status,
                    }
                },
                "tags": {"http.status_code": str(status)},
            },
            kind="transaction",
        )

    def capture_exception(
        self, error: object, context: ErrorContext | None = None
    ) -> str | None:
        if not self._configured():
            return None
        name = type(error).__name__
        metadata: dict[str, object] = {"type": name, "value": name}
        if isinstance(error, BaseException) and error.__traceback__ is not None:
            frames = deque(maxlen=30)
            for frame, lineno in walk_tb(error.__traceback__):
                frames.append(
                    {
                        "filename": PurePath(frame.f_code.co_filename).name,
                        "function": frame.f_code.co_name,
                        "lineno": lineno,
                    }
                )
            metadata["stacktrace"] = {"frames": list(frames)}
        return self._queue_event(
            {**self._event("error", context), "exception": {"values": [metadata]}}
        )

    def capture_message(
        self,
        message: str,
        level: ErrorLevel = "info",
        context: ErrorContext | None = None,
    ) -> str | None:
        if not self._configured():
            return None
        return self._queue_event({**self._event(level, context), "message": message})

    async def _run(self) -> None:
        while True:
            await self._wake.wait()
            self._wake.clear()
            await self._drain(report=False)

    async def _drain(self, *, report: bool) -> bool:
        if (target := self._target) is None:
            return True
        async with self._send_lock:
            with self._lock:
                pending = len(self._queue)
            failures = 0
            for _ in range(pending):
                with self._lock:
                    envelope = self._queue.popleft()
                try:
                    reply = await self._http.post(
                        target.url,
                        envelope,
                        {
                            "Content-Type": "application/x-sentry-envelope",
                            "X-Sentry-Auth": target.auth,
                        },
                        read_body=False,
                    )
                    if not reply.is_success:
                        failures += 1
                except asyncio.CancelledError:
                    with self._lock:
                        self._queue.appendleft(envelope)
                    raise
                except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError):
                    failures += 1
            if failures:
                _logger.warning(
                    "Sentry did not accept %s queued error report(s).", failures
                )
                self._failed = True
            result = not self._failed
            if report:
                self._failed = False
            return result

    async def flush(self, timeout_ms: int | None = None) -> bool:
        if self._target is None:
            return True
        try:
            async with asyncio.timeout(
                (2000 if timeout_ms is None else max(timeout_ms, 0)) / 1000
            ):
                return await self._drain(report=True)
        except TimeoutError:
            return False

    async def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
        if self._worker is not None:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
        try:
            await self.flush()
        finally:
            with self._lock:
                self._queue.clear()
            await self._http.close()
