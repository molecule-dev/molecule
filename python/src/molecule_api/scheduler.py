"""App-scoped scheduling contracts for interval and platform-triggered tasks."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from math import isfinite
from typing import Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "scheduler"
type ScheduledHandler = Callable[[], Awaitable[None]]


@dataclass(frozen=True)
class ScheduledTask:
    name: str
    interval_ms: float
    handler: ScheduledHandler
    enabled: bool = True

    def __post_init__(self) -> None:
        if not isfinite(self.interval_ms) or self.interval_ms <= 0:
            raise ValueError("A scheduled task interval must be positive and finite")


class TaskStatus(TypedDict):
    name: str
    lastRunAt: str | None
    nextRunAt: str | None
    isRunning: bool
    lastError: str | None
    durationMs: int | None
    totalRuns: int
    totalFailures: int
    lastSuccessAt: str | None
    enabled: bool


@runtime_checkable
class SchedulerTaskRunLock(Protocol):
    async def run_exclusive(
        self, task_name: str, run: ScheduledHandler, *, hold_ms: float = 0
    ) -> bool: ...


@runtime_checkable
class SchedulerProvider(Protocol):
    def schedule(self, task: ScheduledTask) -> None: ...
    def unschedule(self, name: str) -> bool: ...
    def get_status(self, name: str) -> TaskStatus | None: ...
    def get_all_statuses(self) -> list[TaskStatus]: ...
    def start(self) -> None: ...
    def stop(self) -> None: ...


class Scheduler:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: SchedulerProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> SchedulerProvider:
        return self.bonds.require(BOND_TYPE, as_type=SchedulerProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_optional_provider(self) -> SchedulerProvider | None:
        return self.get_provider() if self.has_provider() else None

    def schedule(self, task: ScheduledTask) -> None:
        self.get_provider().schedule(task)

    def unschedule(self, name: str) -> bool:
        return self.get_provider().unschedule(name)

    def get_status(self, name: str) -> TaskStatus | None:
        return self.get_provider().get_status(name)

    def get_all_statuses(self) -> list[TaskStatus]:
        return self.get_provider().get_all_statuses()

    def start(self) -> None:
        self.get_provider().start()

    def stop(self) -> None:
        self.get_provider().stop()
