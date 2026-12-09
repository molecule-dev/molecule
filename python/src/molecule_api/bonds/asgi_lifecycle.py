"""ASGI lifecycle state, bounded probes and hooks, and request tracking."""

import asyncio
import inspect
import logging
import os
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from math import isfinite
from time import monotonic

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.bond import BondRegistry
from molecule_api.js_values import js_number, js_string, js_trim
from molecule_api.process_lifecycle import (
    CheckOutcome,
    CheckReport,
    DrainHook,
    LifecycleCheck,
    LivenessReport,
    ProcessLifecycleProvider,
    ReadinessReport,
    Remove,
    ShutdownHook,
    ShutdownReport,
    State,
    StepReport,
    WarmupReport,
    WarmupStep,
    Work,
)

logger = logging.getLogger(__name__)
_PROBES = {"/health/live", "/health/ready"}
DEFAULT_WARMUP_TIMEOUT_MS = 45_000
DEFAULT_CONSECUTIVE_READY_PASSES = 2


def _register[T](
    registry: dict[str, T], name: str, item: T, *, move_to_end: bool = False
) -> Remove:
    if move_to_end:
        registry.pop(name, None)
    registry[name] = item

    def remove() -> None:
        if registry.get(name) is item:
            registry.pop(name)

    return remove


def _elapsed(started: float, clock: Callable[[], float]) -> int:
    return round((clock() - started) * 1000)


def _passing(checks: list[CheckReport]) -> bool:
    return all(check["ok"] or not check["critical"] for check in checks)


class _DeadlineExceeded(TimeoutError):
    pass


def _observe(task: asyncio.Task) -> None:
    if not task.cancelled():
        task.exception()


async def _within[T](work: Callable[[], T | Awaitable[T]], timeout_ms: float) -> T:
    async def run() -> T:
        result = work()
        return await result if inspect.isawaitable(result) else result

    task = asyncio.create_task(run())
    try:
        done, _ = await asyncio.wait({task}, timeout=max(0, timeout_ms) / 1000)
        if not done:
            raise _DeadlineExceeded
        if task.cancelled():
            raise RuntimeError("The lifecycle callback was cancelled.")
        return task.result()
    finally:
        if not task.done():
            task.add_done_callback(_observe)
            task.cancel()


async def _run_step(
    name: str,
    run: Work,
    timeout_ms: float,
    clock: Callable[[], float],
    log: logging.Logger,
    on_error: Callable[[str, Exception], None] | None = None,
) -> StepReport:
    started = clock()
    report: StepReport = {"name": name, "ok": False, "durationMs": 0}
    try:
        await _within(run, timeout_ms)
        report["ok"] = True
    except Exception as error:  # noqa: BLE001 - continue with the remaining hooks
        if isinstance(error, _DeadlineExceeded):
            report["timedOut"] = True
            report["error"] = f"timed out after {timeout_ms}ms"
        else:
            report["error"] = type(error).__name__
        log.warning("Lifecycle step %s failed (%s).", name, report["error"])
        if on_error is not None:
            try:
                on_error(name, error)
            except Exception as callback_error:  # noqa: BLE001 - an observer cannot abort teardown
                log.warning(
                    "Lifecycle error callback failed (%s).",
                    type(callback_error).__name__,
                )
    report["durationMs"] = _elapsed(started, clock)
    return report


class WarmupGate:
    """Run one shared preload pass before requiring consecutive healthy probes."""

    def __init__(
        self,
        *,
        timeout_ms: float = DEFAULT_WARMUP_TIMEOUT_MS,
        consecutive_passes: int = DEFAULT_CONSECUTIVE_READY_PASSES,
        clock: Callable[[], float] = monotonic,
        log: logging.Logger = logger,
    ) -> None:
        self._timeout = timeout_ms
        self._required = max(consecutive_passes, 1)
        self._clock = clock
        self._log = log
        self._steps: dict[str, WarmupStep] = {}
        self._task: asyncio.Task[WarmupReport] | None = None
        self._settled = False
        self._streak = 0

    def register_step(self, step: WarmupStep) -> Remove:
        return _register(self._steps, step.name, step)

    def start(
        self,
        extra_steps: Sequence[WarmupStep] = (),
        *,
        timeout_ms: float | None = None,
        log: logging.Logger | None = None,
    ) -> asyncio.Task[WarmupReport]:
        if self._task is None:
            self._task = asyncio.create_task(
                self._run(
                    (*self._steps.values(), *extra_steps),
                    self._timeout if timeout_ms is None else timeout_ms,
                    self._log if log is None else log,
                )
            )
        return self._task

    async def _run(
        self, steps: Sequence[WarmupStep], timeout_ms: float, log: logging.Logger
    ) -> WarmupReport:
        started = self._clock()
        reports = await asyncio.gather(
            *(
                _run_step(
                    step.name,
                    step.run,
                    timeout_ms if step.timeout_ms is None else step.timeout_ms,
                    self._clock,
                    log,
                )
                for step in steps
            )
        )
        if asyncio.current_task() is self._task:
            self.mark_settled()
        return {
            "ok": all(step["ok"] for step in reports),
            "durationMs": _elapsed(started, self._clock),
            "steps": reports,
        }

    async def run(
        self,
        extra_steps: Sequence[WarmupStep] = (),
        *,
        timeout_ms: float | None = None,
        log: logging.Logger | None = None,
    ) -> WarmupReport:
        return await asyncio.shield(
            self.start(extra_steps, timeout_ms=timeout_ms, log=log)
        )

    def is_settled(self) -> bool:
        return self._settled

    def mark_settled(self) -> None:
        self._settled = True

    def observe(self, passing: bool) -> bool:
        self._streak = self._streak + 1 if self._settled and passing else 0
        return self._streak >= self._required

    def reset(self) -> None:
        self._task = None
        self._streak = 0
        self._settled = False

    async def cancel_pending(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)


class ASGILifecycle:
    """Keep the boot, readiness, drain, and teardown state for one app."""

    def __init__(
        self,
        *,
        default_check_timeout_ms: float = 2000,
        default_hook_timeout_ms: float = 10000,
        default_warmup_timeout_ms: float = DEFAULT_WARMUP_TIMEOUT_MS,
        consecutive_ready_passes: int = DEFAULT_CONSECUTIVE_READY_PASSES,
        clock: Callable[[], float] = monotonic,
        log: logging.Logger = logger,
        on_hook_error: Callable[[str, Exception], None] | None = None,
    ) -> None:
        self._check_timeout = default_check_timeout_ms
        self._hook_timeout = default_hook_timeout_ms
        self._clock = clock
        self._log = log
        self._on_hook_error = on_hook_error
        self._started = clock()
        self._state: State = "starting"
        self._reason: str | None = None
        self._request_count = 0
        self._idle = asyncio.Event()
        self._idle.set()
        self._readiness: dict[str, LifecycleCheck] = {}
        self._liveness: dict[str, LifecycleCheck] = {}
        self._drain: dict[str, DrainHook] = {}
        self._shutdown: dict[str, ShutdownHook] = {}
        self._warmup = WarmupGate(
            timeout_ms=default_warmup_timeout_ms,
            consecutive_passes=consecutive_ready_passes,
            clock=clock,
            log=log,
        )
        self._drain_task: asyncio.Task[list[StepReport]] | None = None
        self._shutdown_task: asyncio.Task[ShutdownReport] | None = None

    def state(self) -> State:
        return self._state

    def mark_ready(self) -> None:
        if self._state == "starting":
            self._state = "ready"
        self._warmup.start()

    def is_draining(self) -> bool:
        return self._state in {"draining", "stopped"}

    def start_draining(self, reason: str | None = None) -> None:
        if self._state != "stopped":
            if reason is not None:
                self._reason = reason
            self._state = "draining"

    def begin_request(self) -> Remove:
        self._request_count += 1
        self._idle.clear()
        released = False

        def finish() -> None:
            nonlocal released
            if not released:
                released = True
                self._request_count -= 1
                if self._request_count == 0:
                    self._idle.set()

        return finish

    def in_flight_requests(self) -> int:
        return self._request_count

    async def wait_for_requests_to_drain(self, timeout_ms: float) -> bool:
        if self._request_count == 0:
            return True
        try:
            async with asyncio.timeout(max(0, timeout_ms) / 1000):
                await self._idle.wait()
        except TimeoutError:
            return False
        return True

    def register_readiness_check(self, check: LifecycleCheck) -> Remove:
        return _register(self._readiness, check.name, check)

    def register_liveness_check(self, check: LifecycleCheck) -> Remove:
        return _register(self._liveness, check.name, check)

    def register_shutdown_hook(self, hook: ShutdownHook) -> Remove:
        return _register(self._shutdown, hook.name, hook, move_to_end=True)

    def register_warmup_step(self, step: WarmupStep) -> Remove:
        return self._warmup.register_step(step)

    def register_drain_hook(self, hook: DrainHook) -> Remove:
        return _register(self._drain, hook.name, hook, move_to_end=True)

    async def _run_check(self, check: LifecycleCheck) -> CheckReport:
        started = self._clock()
        timeout_ms = (
            self._check_timeout if check.timeout_ms is None else check.timeout_ms
        )
        report: CheckReport = {
            "name": check.name,
            "ok": False,
            "critical": check.critical,
            "durationMs": 0,
        }
        try:
            outcome = await _within(check.check, timeout_ms)
            if isinstance(outcome, CheckOutcome):
                report["ok"] = outcome.ok
                if outcome.detail is not None:
                    report["detail"] = outcome.detail
            else:
                report["ok"] = outcome is not False
        except Exception as error:  # noqa: BLE001 - a check failure must stay within the probe
            if isinstance(error, _DeadlineExceeded):
                report["timedOut"] = True
                report["detail"] = f"timed out after {timeout_ms}ms"
            else:
                report["detail"] = type(error).__name__
        report["durationMs"] = _elapsed(started, self._clock)
        return report

    async def _run_step(self, name: str, run: Work, timeout_ms: float) -> StepReport:
        return await _run_step(
            name, run, timeout_ms, self._clock, self._log, self._on_hook_error
        )

    async def run_warmup(self) -> WarmupReport:
        return await self._warmup.run()

    def is_warm(self) -> bool:
        return self._warmup.is_settled()

    async def _do_drain(self, reason: str | None) -> list[StepReport]:
        reports = []
        for hook in sorted(self._drain.values(), key=lambda item: item.order):
            limit = self._hook_timeout if hook.timeout_ms is None else hook.timeout_ms
            reports.append(
                await self._run_step(hook.name, partial(hook.run, reason), limit)
            )
        return reports

    async def run_drain_hooks(self, reason: str | None = None) -> list[StepReport]:
        if self._drain_task is None:
            self._drain_task = asyncio.create_task(
                self._do_drain(self._reason if reason is None else reason)
            )
        return await asyncio.shield(self._drain_task)

    async def is_ready(self) -> ReadinessReport:
        checks = []
        if not self.is_draining():
            checks = await asyncio.gather(
                *(self._run_check(check) for check in self._readiness.values())
            )
        passing = self._warmup.observe(self._state == "ready" and _passing(checks))
        draining = self.is_draining()
        return {
            "ready": passing,
            "state": self._state,
            "draining": draining,
            "warm": self.is_warm(),
            "inFlightRequests": self._request_count,
            "checks": [] if draining else checks,
        }

    async def is_live(self) -> LivenessReport:
        checks = await asyncio.gather(
            *(self._run_check(check) for check in self._liveness.values())
        )
        return {
            "live": self._state != "stopped" and _passing(checks),
            "state": self._state,
            "uptimeMs": _elapsed(self._started, self._clock),
            "checks": checks,
        }

    async def _do_shutdown(self, reason: str | None) -> ShutdownReport:
        started = self._clock()
        self.start_draining(reason)
        in_flight = self._request_count
        await self._warmup.cancel_pending()
        reports = []
        for hook in sorted(self._shutdown.values(), key=lambda item: item.order):
            limit = self._hook_timeout if hook.timeout_ms is None else hook.timeout_ms
            reports.append(await self._run_step(hook.name, hook.run, limit))
        self._state = "stopped"
        report: ShutdownReport = {
            "state": "stopped",
            "durationMs": _elapsed(started, self._clock),
            "inFlightAtStart": in_flight,
            "hooks": reports,
        }
        if self._reason is not None:
            report["reason"] = self._reason
        return report

    async def run_shutdown_hooks(self, reason: str | None = None) -> ShutdownReport:
        if self._shutdown_task is None:
            self._shutdown_task = asyncio.create_task(self._do_shutdown(reason))
        return await asyncio.shield(self._shutdown_task)


def read_lifecycle_number(bonds: BondRegistry, key: str) -> float | None:
    lookup = getattr(bonds.get("config"), "get", None)
    try:
        value = lookup(key) if callable(lookup) else None
        if value is not None and js_trim(js_string(value)):
            parsed = js_number(value)
            if isfinite(parsed):
                return parsed
    except Exception as error:  # noqa: BLE001 - an unavailable provider falls back to the environment
        logger.debug("Lifecycle config lookup failed (%s).", type(error).__name__)
    raw = os.getenv(key, "")
    if js_trim(raw):
        parsed = js_number(raw)
        if isfinite(parsed):
            return parsed
    return None


def resolve_lifecycle_number(bonds: BondRegistry, key: str, fallback: float) -> float:
    value = read_lifecycle_number(bonds, key)
    return fallback if value is None else value


@dataclass(frozen=True)
class HealthcheckDeclaration:
    interval_ms: float | None = None
    timeout_ms: float | None = None


def resolve_healthcheck_declaration(bonds: BondRegistry) -> HealthcheckDeclaration:
    return HealthcheckDeclaration(
        read_lifecycle_number(bonds, "LB_HEALTHCHECK_INTERVAL_MS"),
        read_lifecycle_number(bonds, "LB_HEALTHCHECK_TIMEOUT_MS"),
    )


def derived_flip_wait_ms(declaration: HealthcheckDeclaration) -> float:
    if declaration.interval_ms is None:
        return 0
    return 3 * declaration.interval_ms + (declaration.timeout_ms or 0) + 2_000


def resolve_flip_wait_ms(
    bonds: BondRegistry,
    *,
    flip_wait_ms: float | None = None,
    declaration: HealthcheckDeclaration | None = None,
) -> float:
    if flip_wait_ms is not None:
        return flip_wait_ms
    configured = read_lifecycle_number(bonds, "SHUTDOWN_LB_FLIP_WAIT_MS")
    if configured is not None:
        return configured
    derived = derived_flip_wait_ms(
        declaration or resolve_healthcheck_declaration(bonds)
    )
    if derived > 0:
        return derived
    return 5_000 if os.getenv("NODE_ENV") == "production" else 0


def check_healthcheck_consistency(
    declaration: HealthcheckDeclaration, flip_wait_ms: float
) -> str | None:
    interval = declaration.interval_ms
    if interval is None:
        return None
    timeout = declaration.timeout_ms or 0
    required = 2 * interval + timeout
    if flip_wait_ms >= required:
        return None
    recommended = derived_flip_wait_ms(declaration)
    return (
        f"Load-balancer health check mismatch: the check runs every {js_string(interval)}ms "
        f"with a {js_string(timeout)}ms timeout, so the proxy needs at least "
        f"{js_string(required)}ms (2 x interval + timeout) to observe two failed checks, "
        f"but the shutdown flip window is only {js_string(flip_wait_ms)}ms. Requests will "
        "keep arriving after /health/ready turns 503 and be refused. Fix: set "
        f"SHUTDOWN_LB_FLIP_WAIT_MS={js_string(recommended)} "
        "(3 x interval + timeout + 2000ms margin), or unset LB_HEALTHCHECK_INTERVAL_MS."
    )


def apply_draining_response_headers(
    provider: ProcessLifecycleProvider,
    headers: Mapping[str, str] | None = None,
    *,
    http_version: str = "1.1",
) -> dict[str, str]:
    """Return drain headers for a response, limiting connection close to HTTP/1."""
    if not provider.is_draining():
        return {}
    values = {
        key: value
        for key, value in (headers or {}).items()
        if key.lower() != "connection"
    }
    if http_version in {"1.0", "1.1"}:
        values["Connection"] = "close"
    return values


class LifecycleMiddleware:
    """Track requests through ASGI response completion, including streaming."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        provider: ProcessLifecycleProvider,
        track_requests: bool = True,
    ) -> None:
        self.app = app
        self.provider = provider
        self.track_requests = track_requests

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        release = (
            self.provider.begin_request()
            if self.track_requests and scope["path"] not in _PROBES
            else None
        )

        async def send_with_lifecycle(message: Message) -> None:
            if message[
                "type"
            ] == "http.response.start" and apply_draining_response_headers(
                self.provider, http_version=scope.get("http_version", "1.1")
            ):
                headers = [
                    (key, value)
                    for key, value in message.get("headers", [])
                    if key.lower() != b"connection"
                ]
                message = {**message, "headers": [*headers, (b"connection", b"close")]}
            await send(message)

        try:
            await self.app(scope, receive, send_with_lifecycle)
        finally:
            if release is not None:
                release()
