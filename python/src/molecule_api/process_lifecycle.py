"""Application-scoped lifecycle contracts and deferred hook registration."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable
from uuid import uuid4

from molecule_api.bond import BondRegistry

BOND_TYPE = "process-lifecycle"
_REGISTRATION = "process-lifecycle-registration"
type State = Literal["starting", "ready", "draining", "stopped"]
type Remove = Callable[[], None]
type Work = Callable[[], Awaitable[None] | None]


@dataclass(frozen=True)
class CheckOutcome:
    ok: bool
    detail: str | None = None


type CheckResult = bool | None | CheckOutcome


@dataclass(frozen=True)
class LifecycleCheck:
    name: str
    check: Callable[[], Awaitable[CheckResult] | CheckResult]
    timeout_ms: float | None = None
    critical: bool = True
    description: str | None = None


@dataclass(frozen=True)
class WarmupStep:
    name: str
    run: Work
    timeout_ms: float | None = None


@dataclass(frozen=True)
class ShutdownHook:
    name: str
    run: Work
    order: int = 0
    timeout_ms: float | None = None


@dataclass(frozen=True)
class DrainHook:
    name: str
    run: Callable[[str | None], Awaitable[None] | None]
    order: int = 0
    timeout_ms: float | None = None


class CheckReport(TypedDict):
    name: str
    ok: bool
    critical: bool
    durationMs: int
    detail: NotRequired[str]
    timedOut: NotRequired[bool]


class StepReport(TypedDict):
    name: str
    ok: bool
    durationMs: int
    error: NotRequired[str]
    timedOut: NotRequired[bool]


class WarmupReport(TypedDict):
    ok: bool
    durationMs: int
    steps: list[StepReport]


class ShutdownReport(TypedDict):
    state: Literal["stopped"]
    reason: NotRequired[str]
    durationMs: int
    inFlightAtStart: int
    hooks: list[StepReport]


class ReadinessReport(TypedDict):
    ready: bool
    state: State
    draining: bool
    warm: bool
    inFlightRequests: int
    checks: list[CheckReport]


class LivenessReport(TypedDict):
    live: bool
    state: State
    uptimeMs: int
    checks: list[CheckReport]


@runtime_checkable
class ProcessLifecycleProvider(Protocol):
    def state(self) -> State: ...
    def mark_ready(self) -> None: ...
    def is_draining(self) -> bool: ...
    def start_draining(self, reason: str | None = None) -> None: ...
    def begin_request(self) -> Remove: ...
    def in_flight_requests(self) -> int: ...
    async def wait_for_requests_to_drain(self, timeout_ms: float) -> bool: ...
    def register_readiness_check(self, check: LifecycleCheck) -> Remove: ...
    def register_liveness_check(self, check: LifecycleCheck) -> Remove: ...
    def register_shutdown_hook(self, hook: ShutdownHook) -> Remove: ...
    def register_warmup_step(self, step: WarmupStep) -> Remove: ...
    async def run_warmup(self) -> WarmupReport: ...
    def is_warm(self) -> bool: ...
    def register_drain_hook(self, hook: DrainHook) -> Remove: ...
    async def run_drain_hooks(self, reason: str | None = None) -> list[StepReport]: ...
    async def is_ready(self) -> ReadinessReport: ...
    async def is_live(self) -> LivenessReport: ...
    async def run_shutdown_hooks(self, reason: str | None = None) -> ShutdownReport: ...


@dataclass
class _Registration:
    apply: Callable[[ProcessLifecycleProvider], Remove]
    remove: Remove | None = None


class ProcessLifecycle:
    """Keep registered hooks scoped to the current app across provider changes."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ProcessLifecycleProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)
        for registration in self.bonds.get_all(_REGISTRATION).values():
            if isinstance(registration, _Registration):
                if registration.remove is not None:
                    registration.remove()
                registration.remove = registration.apply(provider)

    def get_provider(self) -> ProcessLifecycleProvider:
        return self.bonds.require(BOND_TYPE, as_type=ProcessLifecycleProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def reset_registrations_for_tests(self) -> None:
        for registration in self.bonds.get_all(_REGISTRATION).values():
            if (
                isinstance(registration, _Registration)
                and registration.remove is not None
            ):
                registration.remove()
                registration.remove = None
        self.bonds.unbond_all(_REGISTRATION)

    def _register(self, apply: Callable[[ProcessLifecycleProvider], Remove]) -> Remove:
        name = uuid4().hex
        registration = _Registration(apply)
        if self.has_provider():
            registration.remove = registration.apply(self.get_provider())
        self.bonds.bond(_REGISTRATION, name, registration)

        def remove() -> None:
            self.bonds.unbond(_REGISTRATION, name)
            if registration.remove is not None:
                registration.remove()
                registration.remove = None

        return remove

    def register_readiness_check(self, check: LifecycleCheck) -> Remove:
        return self._register(lambda provider: provider.register_readiness_check(check))

    def register_liveness_check(self, check: LifecycleCheck) -> Remove:
        return self._register(lambda provider: provider.register_liveness_check(check))

    def register_shutdown_hook(self, hook: ShutdownHook) -> Remove:
        return self._register(lambda provider: provider.register_shutdown_hook(hook))

    def register_warmup_step(self, step: WarmupStep) -> Remove:
        return self._register(lambda provider: provider.register_warmup_step(step))

    def register_drain_hook(self, hook: DrainHook) -> Remove:
        return self._register(lambda provider: provider.register_drain_hook(hook))

    async def is_ready(self) -> ReadinessReport:
        return await self.get_provider().is_ready()

    async def is_live(self) -> LivenessReport:
        return await self.get_provider().is_live()

    def is_draining(self) -> bool:
        return self.get_provider().is_draining()

    def start_draining(self, reason: str | None = None) -> None:
        self.get_provider().start_draining(reason)

    def begin_request(self) -> Remove:
        return self.get_provider().begin_request()

    def in_flight_requests(self) -> int:
        return self.get_provider().in_flight_requests()

    async def wait_for_requests_to_drain(self, timeout_ms: float) -> bool:
        return await self.get_provider().wait_for_requests_to_drain(timeout_ms)

    def mark_ready(self) -> None:
        self.get_provider().mark_ready()

    async def run_warmup(self) -> WarmupReport:
        return await self.get_provider().run_warmup()

    def is_warm(self) -> bool:
        return self.get_provider().is_warm()

    async def run_drain_hooks(self, reason: str | None = None) -> list[StepReport]:
        return await self.get_provider().run_drain_hooks(reason)

    async def run_shutdown_hooks(self, reason: str | None = None) -> ShutdownReport:
        return await self.get_provider().run_shutdown_hooks(reason)
