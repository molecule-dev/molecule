"""Run scheduled tasks on the application event loop."""

import asyncio
from datetime import UTC, datetime, timedelta
from math import isfinite

from molecule_api.bonds.scheduler_runtime import TaskBook, TaskRun
from molecule_api.scheduler import ScheduledTask


class DefaultScheduler(TaskBook):
    def __init__(self, *, stagger_ms: float = 2000) -> None:
        super().__init__()
        if not isfinite(stagger_ms) or stagger_ms < 0:
            raise ValueError("The scheduler stagger must be nonnegative and finite")
        self.stagger_ms = stagger_ms
        self._index = 0
        self._timers: dict[str, asyncio.TimerHandle] = {}
        self._runs: dict[str, asyncio.Task[None]] = {}

    def schedule(self, task: ScheduledTask) -> None:
        self._disarm(task.name)
        super().schedule(task)
        if self._started and task.enabled:
            count = sum(item.task.enabled for item in self._tasks.values())
            delay = (self._index % count) * self.stagger_ms
            self._index += 1
            self._arm(self._tasks[task.name], delay)

    def unschedule(self, name: str) -> bool:
        self._disarm(name)
        return super().unschedule(name)

    def start(self) -> None:
        if self._started:
            return
        asyncio.get_running_loop()
        super().start()
        enabled = [item for item in self._tasks.values() if item.task.enabled]
        for index, item in enumerate(enabled):
            self._arm(item, index * self.stagger_ms)
        self._index = len(enabled)

    def stop(self) -> None:
        super().stop()
        for name in tuple(self._timers):
            self._disarm(name)

    def _arm(self, item: TaskRun, delay_ms: float) -> None:
        item.next_run = datetime.now(UTC) + timedelta(milliseconds=delay_ms)
        self._timers[item.task.name] = asyncio.get_running_loop().call_later(
            delay_ms / 1000, self._tick, item
        )

    def _disarm(self, name: str) -> None:
        if timer := self._timers.pop(name, None):
            timer.cancel()
            self._tasks[name].next_run = None

    def _tick(self, item: TaskRun) -> None:
        name = item.task.name
        if not self._started or self._tasks.get(name) is not item:
            return
        self._arm(item, item.task.interval_ms)
        if name not in self._runs:
            run = asyncio.create_task(self._execute(item))
            self._runs[name] = run
            run.add_done_callback(lambda _: self._runs.pop(name, None))

    async def _execute(self, item: TaskRun) -> None:
        await item.execute(include_failure_message=True)

    async def close(self) -> None:
        self.stop()
        current = asyncio.current_task()
        runs = [run for run in self._runs.values() if run is not current]
        for run in runs:
            run.cancel()
        await asyncio.gather(*runs, return_exceptions=True)
