"""In-process cron scheduling with timezone-aware ticks and overlap control."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, tzinfo
from uuid import uuid4

from molecule_api.bonds.cron_schedule import (
    Execution,
    optional_datetime,
    timezone_for,
)
from molecule_api.bonds.local_cron_pattern import LocalCronPattern
from molecule_api.cron import CronHandler, CronJob, CronOptions

logger = logging.getLogger(__name__)


def _to_instant(local: datetime, timezone: tzinfo) -> datetime:
    chosen = local.replace(tzinfo=timezone)
    other = chosen.replace(fold=1)
    if chosen.utcoffset() != other.utcoffset():
        # node-cron resolves overlaps using the zone offset at the wall time
        # interpreted initially as UTC.
        guessed_offset = local.replace(tzinfo=UTC).astimezone(timezone).utcoffset()
        if other.utcoffset() == guessed_offset:
            chosen = other
    return chosen.astimezone(UTC)


@dataclass
class _Scheduled:
    execution: Execution
    pattern: LocalCronPattern
    timezone: tzinfo
    start: datetime | None
    end: datetime | None
    limit: int | None
    next_run: datetime | None = None
    timer: asyncio.Task[None] | None = None

    def at_limit(self) -> bool:
        return self.limit is not None and self.execution.run_count >= self.limit


class LocalCron:
    """Schedule handlers in the current event loop."""

    def __init__(self, *, timezone: str | None = None) -> None:
        self._timezone = timezone
        self._jobs: dict[str, _Scheduled] = {}
        self._running: set[asyncio.Task[None]] = set()

    @staticmethod
    def _next(record: _Scheduled, now: datetime) -> datetime | None:
        start = now
        if record.start is not None and record.start > now:
            start = record.start - timedelta(microseconds=1)
        base = start.astimezone(record.timezone).replace(tzinfo=None)
        for local in record.pattern.after(base):
            candidate = _to_instant(local, record.timezone)
            if record.end is not None and candidate > record.end:
                break
            if (
                candidate >= start
                and candidate.astimezone(record.timezone).replace(tzinfo=None) == local
            ):
                return candidate
        return None

    async def schedule(
        self,
        name: str,
        cron: str,
        handler: CronHandler,
        options: CronOptions | None = None,
    ) -> str:
        options = options or {}
        pattern = LocalCronPattern.parse(cron, name)
        identifier = str(uuid4())
        record = _Scheduled(
            Execution(
                identifier,
                name,
                cron,
                handler,
                no_overlap=options.get("noOverlap", False),
            ),
            pattern,
            timezone_for(options.get("timezone", self._timezone)),
            optional_datetime(options.get("startDate")),
            optional_datetime(options.get("endDate")),
            options.get("maxRuns"),
        )
        self._jobs[identifier] = record
        now = datetime.now(UTC)
        if (
            options.get("runOnInit")
            and not record.at_limit()
            and (record.start is None or now >= record.start)
            and (record.end is None or now <= record.end)
        ):
            await self._execute(record, scheduled=True)
        if self._jobs.get(identifier) is record and record.execution.status == "active":
            self._start(record)
        return identifier

    def _start(self, record: _Scheduled) -> None:
        record.next_run = (
            None if record.at_limit() else self._next(record, datetime.now(UTC))
        )
        if record.next_run is None:
            record.execution.status = "completed"
        else:
            record.timer = asyncio.create_task(self._ticks(record))

    @staticmethod
    def _stop(record: _Scheduled) -> None:
        record.next_run = None
        if record.timer is not None:
            record.timer.cancel()
            record.timer = None

    def _find(self, job_id: str) -> _Scheduled:
        if job_id not in self._jobs:
            raise LookupError(f"Cron job {job_id!r} does not exist.")
        return self._jobs[job_id]

    async def _ticks(self, record: _Scheduled) -> None:
        while record.execution.status == "active" and record.next_run is not None:
            now = datetime.now(UTC)
            delay = (record.next_run - now).total_seconds()
            if delay > 0:
                await asyncio.sleep(min(60, delay))
                continue
            if not record.at_limit() and not (
                record.execution.no_overlap and record.execution.running
            ):
                record.execution.start()
                task = asyncio.create_task(self._run(record, scheduled=True))
                self._running.add(task)
                task.add_done_callback(self._running.discard)
            record.next_run = self._next(record, now)
        if record.execution.status == "active":
            record.execution.status = "completed"

    async def _run(self, record: _Scheduled, *, scheduled: bool) -> None:
        try:
            await record.execution.run()
        except Exception as error:
            if not scheduled:
                raise
            logger.warning("Scheduled cron handler failed (%s).", type(error).__name__)
        finally:
            if record.at_limit():
                record.execution.status = "completed"
                self._stop(record)

    async def _execute(self, record: _Scheduled, *, scheduled: bool) -> None:
        record.execution.start()
        await self._run(record, scheduled=scheduled)

    async def cancel(self, job_id: str) -> None:
        record = self._find(job_id)
        self._stop(record)
        self._jobs.pop(job_id)

    async def list(self) -> list[CronJob]:
        return [
            record.execution.snapshot(record.next_run) for record in self._jobs.values()
        ]

    async def pause(self, job_id: str) -> None:
        record = self._find(job_id)
        self._stop(record)
        record.execution.status = "paused"

    async def resume(self, job_id: str) -> None:
        record = self._find(job_id)
        if record.execution.status != "active":
            record.execution.status = "active"
            self._start(record)

    async def run_now(self, job_id: str) -> None:
        record = self._find(job_id)
        if record.at_limit():
            raise RuntimeError(f"Cron job {job_id!r} reached its execution limit.")
        await self._execute(record, scheduled=False)

    async def close(self) -> None:
        timers = [
            record.timer for record in self._jobs.values() if record.timer is not None
        ]
        for record in self._jobs.values():
            self._stop(record)
        self._jobs.clear()
        # Stop waiting jobs immediately and let handlers already running observe cancellation.
        running = self._running - {asyncio.current_task()}
        for task in running:
            task.cancel()
        await asyncio.gather(*timers, *running, return_exceptions=True)
