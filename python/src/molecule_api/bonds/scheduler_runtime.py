"""Track executable tasks and the status shared by scheduler providers."""

import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from time import monotonic_ns

from molecule_api.scheduler import ScheduledTask, SchedulerTaskRunLock, TaskStatus

_log = logging.getLogger(__name__)


def _iso(value: datetime | None) -> str | None:
    return (
        value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if value
        else None
    )


@dataclass
class TaskRun:
    task: ScheduledTask
    last_run: datetime | None = None
    next_run: datetime | None = None
    last_success: datetime | None = None
    running: bool = False
    error: str | None = None
    duration_ms: int | None = None
    runs: int = 0
    failures: int = 0

    async def execute(
        self,
        lock: SchedulerTaskRunLock | None = None,
        *,
        hold_ms: float = 0,
        include_failure_message: bool = False,
    ) -> None:
        if self.running:
            return
        self.running = True
        start = monotonic_ns()
        ran = False

        async def run() -> None:
            nonlocal ran
            ran = True
            await self.task.handler()

        try:
            if lock is None:
                await run()
            else:
                await lock.run_exclusive(self.task.name, run, hold_ms=hold_ms)
        except Exception as error:  # noqa: BLE001 - isolate failures from subsequent runs
            error_type = type(error).__name__
            self.error = str(error) if include_failure_message else error_type
            self.failures += 1
            _log.warning("Scheduled handler failed (%s).", error_type)
        else:
            if not ran:
                return
            self.error = None
            self.last_success = datetime.now(UTC)
        finally:
            self.running = False
        if ran:
            self.last_run = datetime.now(UTC)
            self.duration_ms = (monotonic_ns() - start) // 1_000_000
            self.runs += 1

    def status(self) -> TaskStatus:
        return {
            "name": self.task.name,
            "lastRunAt": _iso(self.last_run),
            "nextRunAt": _iso(self.next_run),
            "isRunning": self.running,
            "lastError": self.error,
            "durationMs": self.duration_ms,
            "totalRuns": self.runs,
            "totalFailures": self.failures,
            "lastSuccessAt": _iso(self.last_success),
            "enabled": self.task.enabled,
        }


class TaskBook:
    def __init__(self) -> None:
        self._tasks: dict[str, TaskRun] = {}
        self._started = False

    def schedule(self, task: ScheduledTask) -> None:
        self._tasks[task.name] = TaskRun(task)

    def unschedule(self, name: str) -> bool:
        return self._tasks.pop(name, None) is not None

    def get_status(self, name: str) -> TaskStatus | None:
        return item.status() if (item := self._tasks.get(name)) else None

    def get_all_statuses(self) -> list[TaskStatus]:
        return [item.status() for item in self._tasks.values()]

    def start(self) -> None:
        self._started = True

    def stop(self) -> None:
        self._started = False
