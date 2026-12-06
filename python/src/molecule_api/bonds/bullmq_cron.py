"""Persistent BullMQ cron schedules and cluster-wide pause flags."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable

from bullmq import Job, Queue, Worker

from molecule_api.bonds.cron_schedule import (
    Execution,
    optional_datetime,
    timezone_for,
    validate_expression,
)
from molecule_api.bonds.redis_connection import fail_fast_redis, redis_url
from molecule_api.cron import CronHandler, CronJob, CronOptions

logger = logging.getLogger(__name__)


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
        validate_expression(cron, name)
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
        if records:
            flags = await self._client.mget(
                [self._pause_key(record.id) for record in records]
            )
            for record, paused in zip(records, flags, strict=True):
                record.status = "paused" if paused else "active"
        return [record.snapshot() for record in records]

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
