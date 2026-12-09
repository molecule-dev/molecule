"""Persistent BullMQ cron schedules and cluster-wide pause flags."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable
from datetime import UTC, datetime

from bullmq import Job, Queue, Worker
from bullmq.job_scheduler import default_repeat_strategy

from molecule_api.bonds.cron_schedule import (
    Execution,
    optional_datetime,
    timezone_for,
    validate_expression,
)
from molecule_api.bonds.redis_connection import fail_fast_redis, redis_url
from molecule_api.cron import CronHandler, CronJob, CronOptions

logger = logging.getLogger(__name__)


_LAST_WEEKDAY = re.compile(r"(?<![A-Z0-9])([0-7]|SUN|MON|TUE|WED|THU|FRI|SAT)L(?=,|$)", re.IGNORECASE)
_WEEKDAYS = {day: str(index) for index, day in enumerate(("SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"))}


def _native_pattern(pattern: str) -> str:
    fields = pattern.split()
    if not fields:
        return pattern

    def last_weekday(match: re.Match[str]) -> str:
        weekday = match[1].upper()
        return "L" + _WEEKDAYS.get(weekday, "0" if weekday == "7" else weekday)

    fields[-1] = _LAST_WEEKDAY.sub(last_weekday, fields[-1])
    return " ".join(fields)


def _repeat_strategy(millis, options):
    if pattern := options.get("pattern"):
        options = {**options, "pattern": _native_pattern(pattern)}
    return default_repeat_strategy(millis, options)


class BullMQCron:
    """Share BullMQ job schedulers with Node services while keeping callbacks local."""

    def __init__(
        self,
        url: str,
        *,
        queue_name: str = "molecule-cron",
        timezone: str | None = None,
        timeout: float = 2,
        on_error: Callable[[Exception], None] | None = None,
    ) -> None:
        self._url = url
        self._name = queue_name
        self._timezone = timezone
        self._on_error = on_error
        self._client = fail_fast_redis(url, timeout)
        self._queue = Queue(queue_name, {"connection": self._client})
        self._queue.jobScheduler.repeat_strategy = _repeat_strategy
        self._worker: Worker | None = None
        self._jobs: dict[str, Execution] = {}
        self._lock = asyncio.Lock()
        self._closed = False

    @classmethod
    def from_environment(cls) -> BullMQCron:
        return cls(redis_url())

    def _pause_key(self, name: str) -> str:
        return f"{self._name}:cron-paused:{name}"

    def _lookup(self, job_id: str) -> Execution:
        if job_id not in self._jobs:
            raise LookupError(f"Cron job {job_id!r} does not exist.")
        return self._jobs[job_id]

    def _error(self, error: Exception, *_args: object) -> None:
        logger.warning("BullMQ cron worker encountered %s.", type(error).__name__)
        if self._on_error is not None:
            try:
                self._on_error(error)
            except Exception as failure:  # noqa: BLE001 - custom reporting must preserve the worker
                logger.warning(
                    "Cron error callback failed (%s).", type(failure).__name__
                )

    async def _process(self, job: Job, _token: str) -> None:
        record = self._jobs.get(job.name)
        if record is None:
            logger.warning("BullMQ cron tick has no locally registered handler.")
            return
        if await self._client.get(self._pause_key(job.name)):
            record.status = "paused"
            return
        record.status = "active"
        if record.no_overlap and record.running:
            return
        record.start()
        try:
            await record.run()
        except Exception as error:  # noqa: BLE001 - retain a failed job without storing the application's error details
            logger.warning("BullMQ cron handler failed (%s).", type(error).__name__)
            raise RuntimeError("The scheduled cron handler failed.") from None

    async def schedule(
        self,
        name: str,
        cron: str,
        handler: CronHandler,
        options: CronOptions | None = None,
    ) -> str:
        options = options or {}
        validate_expression(_native_pattern(cron), name)
        timezone = options.get("timezone", self._timezone)
        if timezone is not None:
            timezone_for(timezone)
        repeats: dict[str, str | int] = {"pattern": cron}
        if timezone is not None:
            repeats["tz"] = timezone
        if "maxRuns" in options:
            repeats["limit"] = options["maxRuns"]
        for key in ("startDate", "endDate"):
            if date := optional_datetime(options.get(key)):
                repeats[key] = int(date.timestamp() * 1000)
        record = Execution(
            name, name, cron, handler, no_overlap=options.get("noOverlap", False)
        )
        async with self._lock:
            if self._closed:
                raise RuntimeError("The cron provider is closed.")
            await self._queue.upsertJobScheduler(name, repeats, name, {})
            self._jobs[name] = record
            if self._worker is None:
                self._worker = Worker(
                    self._name, self._process, {"connection": self._url}
                )
                self._worker.jobScheduler.repeat_strategy = _repeat_strategy
                self._worker.on("error", self._error)
        if options.get("runOnInit"):
            record.start()
            await record.run()
        return name

    async def cancel(self, job_id: str) -> None:
        async with self._lock:
            removed = await self._queue.removeJobScheduler(job_id)
            if removed != 0 and job_id not in self._jobs:
                raise LookupError(f"Cron job {job_id!r} does not exist.")
            await self._client.delete(self._pause_key(job_id))
            self._jobs.pop(job_id, None)

    async def list(self) -> list[CronJob]:
        records = list(self._jobs.values())
        if not records:
            return []
        flags, schedulers = await asyncio.gather(
            self._client.mget([self._pause_key(record.id) for record in records]),
            asyncio.gather(*(self._queue.getJobScheduler(record.id) for record in records)),
        )
        jobs = []
        for record, paused, scheduler in zip(records, flags, schedulers, strict=True):
            record.status = "paused" if paused else "active"
            scheduled = scheduler.get("next") if scheduler and not paused else None
            next_run = datetime.fromtimestamp(scheduled / 1000, UTC) if scheduled is not None else None
            jobs.append(record.snapshot(next_run))
        return jobs

    async def pause(self, job_id: str) -> None:
        record = self._lookup(job_id)
        await self._client.set(self._pause_key(job_id), "1")
        record.status = "paused"

    async def resume(self, job_id: str) -> None:
        record = self._lookup(job_id)
        await self._client.delete(self._pause_key(job_id))
        record.status = "active"

    async def run_now(self, job_id: str) -> None:
        record = self._lookup(job_id)
        record.start()
        await record.run()

    async def close(self) -> None:
        async with self._lock:
            if self._closed:
                return
            self._closed = True
        try:
            if self._worker is not None:
                await self._worker.close()
        finally:
            await self._queue.close()
