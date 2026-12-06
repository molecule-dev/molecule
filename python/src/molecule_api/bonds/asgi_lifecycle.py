"""ASGI lifecycle state, bounded probes and hooks, and request tracking."""

import asyncio
import inspect
import logging
from collections.abc import Awaitable, Callable
from functools import partial
from time import monotonic

from starlette.types import ASGIApp, Message, Receive, Scope, Send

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


def _register[T](registry: dict[str, T], name: str, item: T) -> Remove:
    registry[name] = item

    def remove() -> None:
        if registry.get(name) is item:
            registry.pop(name)

    return remove


def _elapsed(started: float) -> int:
    return round((monotonic() - started) * 1000)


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


class ASGILifecycle:
    """Keep the boot, readiness, drain, and teardown state for one app."""

    def __init__(
        self,
        *,
        default_check_timeout_ms: float = 2000,
        default_hook_timeout_ms: float = 10000,
        default_warmup_timeout_ms: float = 45000,
        consecutive_ready_passes: int = 2,
    ) -> None:
        self._check_timeout = default_check_timeout_ms
        self._hook_timeout = default_hook_timeout_ms
        self._warmup_timeout = default_warmup_timeout_ms
        self._required_passes = max(consecutive_ready_passes, 1)
        self._started = monotonic()
        self._state: State = "starting"
        self._reason: str | None = None
        self._pass_count = 0
        self._request_count = 0
        self._idle = asyncio.Event()
        self._idle.set()
        self._readiness: dict[str, LifecycleCheck] = {}
        self._liveness: dict[str, LifecycleCheck] = {}
        self._drain: dict[str, DrainHook] = {}
        self._shutdown: dict[str, ShutdownHook] = {}
        self._warmup: dict[str, WarmupStep] = {}
        self._warmup_task: asyncio.Task[WarmupReport] | None = None
        self._drain_task: asyncio.Task[list[StepReport]] | None = None
        self._shutdown_task: asyncio.Task[ShutdownReport] | None = None

    def state(self) -> State:
        return self._state

    def mark_ready(self) -> None:
        if self._state == "starting":
            self._state = "ready"
        self._start_warmup()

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
        return _register(self._shutdown, hook.name, hook)

    def register_warmup_step(self, step: WarmupStep) -> Remove:
        return _register(self._warmup, step.name, step)

    def register_drain_hook(self, hook: DrainHook) -> Remove:
        return _register(self._drain, hook.name, hook)

    async def _run_check(self, check: LifecycleCheck) -> CheckReport:
        started = monotonic()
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
        report["durationMs"] = _elapsed(started)
        return report

    async def _run_step(self, name: str, run: Work, timeout_ms: float) -> StepReport:
        started = monotonic()
        report: StepReport = {"name": name, "ok": False, "durationMs": 0}
        try:
            await _within(run, timeout_ms)
            report["ok"] = True
        except Exception as error:  # noqa: BLE001 - report failure and proceed with the remaining hooks
            if isinstance(error, _DeadlineExceeded):
                report["timedOut"] = True
                report["error"] = f"timed out after {timeout_ms}ms"
            else:
                report["error"] = type(error).__name__
            logger.warning("Lifecycle step %s failed (%s).", name, report["error"])
        report["durationMs"] = _elapsed(started)
        return report

    def _start_warmup(self) -> asyncio.Task[WarmupReport]:
        if self._warmup_task is None:
            self._warmup_task = asyncio.create_task(
                self._do_warmup(tuple(self._warmup.values()))
            )
        return self._warmup_task

    async def _do_warmup(self, warmup_steps: tuple[WarmupStep, ...]) -> WarmupReport:
        started = monotonic()
        steps = await asyncio.gather(
            *(
                self._run_step(
                    step.name,
                    step.run,
                    self._warmup_timeout
                    if step.timeout_ms is None
                    else step.timeout_ms,
                )
                for step in warmup_steps
            )
        )
        return {
            "ok": all(step["ok"] for step in steps),
            "durationMs": _elapsed(started),
            "steps": steps,
        }

    async def run_warmup(self) -> WarmupReport:
        return await asyncio.shield(self._start_warmup())

    def is_warm(self) -> bool:
        return (
            self._warmup_task is not None
            and self._warmup_task.done()
            and not self._warmup_task.cancelled()
        )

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
        warm = self.is_warm()
        if self._state == "ready" and warm and _passing(checks):
            self._pass_count = min(self._pass_count + 1, self._required_passes)
        else:
            self._pass_count = 0
        draining = self.is_draining()
        return {
            "ready": self._pass_count >= self._required_passes,
            "state": self._state,
            "draining": draining,
            "warm": warm,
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
            "uptimeMs": _elapsed(self._started),
            "checks": checks,
        }

    async def _do_shutdown(self, reason: str | None) -> ShutdownReport:
        started = monotonic()
        self.start_draining(reason)
        in_flight = self._request_count
        if self._warmup_task is not None and not self._warmup_task.done():
            self._warmup_task.cancel()
            await asyncio.gather(self._warmup_task, return_exceptions=True)
        reports = []
        for hook in sorted(self._shutdown.values(), key=lambda item: item.order):
            limit = self._hook_timeout if hook.timeout_ms is None else hook.timeout_ms
            reports.append(await self._run_step(hook.name, hook.run, limit))
        self._state = "stopped"
        report: ShutdownReport = {
            "state": "stopped",
            "durationMs": _elapsed(started),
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


class LifecycleMiddleware:
    """Track requests through ASGI response completion, including streaming."""

    def __init__(self, app: ASGIApp, *, provider: ProcessLifecycleProvider) -> None:
        self.app = app
        self.provider = provider

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        release = (
            self.provider.begin_request() if scope["path"] not in _PROBES else None
        )

        async def send_with_lifecycle(message: Message) -> None:
            if (
                message["type"] == "http.response.start"
                and self.provider.is_draining()
                and scope.get("http_version") in {"1.0", "1.1"}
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
