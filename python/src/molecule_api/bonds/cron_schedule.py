"""Shared cron timing validation and execution records."""

from dataclasses import dataclass
from datetime import UTC, datetime, tzinfo
from zoneinfo import ZoneInfo

from croniter import croniter

from molecule_api.cron import CronHandler, CronJob, CronJobStatus


def optional_datetime(value: datetime | str | None) -> datetime | None:
    if value is None:
        return None
    date = datetime.fromisoformat(value) if isinstance(value, str) else value
    return date.replace(tzinfo=UTC) if date.tzinfo is None else date.astimezone(UTC)


def timezone_for(name: str | None) -> tzinfo:
    return ZoneInfo(name) if name else UTC


def validate_expression(expression: str, name: str) -> None:
    if len(expression.split()) not in {5, 6} or not croniter.is_valid(
        expression, second_at_beginning=True
    ):
        raise ValueError(
            f"Invalid cron expression for job {name!r}. Expected five or six fields."
        )


@dataclass
class Execution:
    id: str
    name: str
    cron: str
    handler: CronHandler
    no_overlap: bool = False
    status: CronJobStatus = "active"
    run_count: int = 0
    last_run: datetime | None = None
    running: int = 0

    def snapshot(self, next_run: datetime | None = None) -> CronJob:
        return CronJob(
            self.id,
            self.name,
            self.cron,
            self.status,
            self.run_count,
            self.last_run,
            next_run,
        )

    def start(self) -> None:
        self.running += 1
        self.run_count += 1
        self.last_run = datetime.now(UTC)

    async def run(self) -> None:
        try:
            await self.handler()
        finally:
            self.running -= 1
