"""Dispatch scheduled tasks from a Cloudflare Worker Cron Trigger."""

import asyncio
import logging
from datetime import UTC, datetime

from molecule_api.bonds.scheduler_runtime import TaskBook
from molecule_api.scheduler import TaskStatus

_LOG = logging.getLogger(__name__)


class CloudflareScheduler(TaskBook):
    def __init__(self, *, respect_interval_within_isolate: bool = False) -> None:
        super().__init__()
        self.respect_interval = respect_interval_within_isolate
        self._sweep = asyncio.Lock()

    async def run_due_tasks(self) -> list[TaskStatus]:
        """Run enabled tasks in registration order from the platform callback."""
        if not self._started:
            _LOG.warning("Cloudflare scheduler: run_due_tasks() called before start(); nothing ran")
            return []
        if self._sweep.locked():
            return self.get_all_statuses()
        async with self._sweep:
            now = datetime.now(UTC)
            for item in list(self._tasks.values()):
                if not self._started:
                    break
                if not item.task.enabled or self._tasks.get(item.task.name) is not item:
                    continue
                if (
                    self.respect_interval
                    and item.last_run is not None
                    and (now - item.last_run).total_seconds() * 1000
                    < item.task.interval_ms
                ):
                    continue
                await item.execute()
            return self.get_all_statuses()
