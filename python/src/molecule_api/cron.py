"""Cron job contracts and registry-backed scheduling."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "cron"
type CronHandler = Callable[[], Awaitable[None]]
type CronJobStatus = Literal["active", "paused", "completed", "failed"]


class CronOptions(TypedDict, total=False):
    timezone: str
    runOnInit: bool
    maxRuns: int
    startDate: datetime | str
    endDate: datetime | str
    noOverlap: bool


@dataclass(frozen=True)
class CronJob:
    id: str
    name: str
    cron: str
    status: CronJobStatus
    run_count: int
    last_run: datetime | None = None
    next_run: datetime | None = None


@runtime_checkable
class CronProvider(Protocol):
    async def schedule(
        self,
        name: str,
        cron: str,
        handler: CronHandler,
        options: CronOptions | None = None,
    ) -> str: ...
    async def cancel(self, job_id: str) -> None: ...
    async def list(self) -> list[CronJob]: ...
    async def pause(self, job_id: str) -> None: ...
    async def resume(self, job_id: str) -> None: ...
    async def run_now(self, job_id: str) -> None: ...


class Cron:
    """Schedule work through the active provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: CronProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> CronProvider:
        return self.bonds.require(BOND_TYPE, as_type=CronProvider)

    async def schedule(
        self,
        name: str,
        cron: str,
        handler: CronHandler,
        options: CronOptions | None = None,
    ) -> str:
        return await self.get_provider().schedule(name, cron, handler, options)

    async def cancel(self, job_id: str) -> None:
        await self.get_provider().cancel(job_id)

    async def list(self) -> list[CronJob]:
        return await self.get_provider().list()

    async def pause(self, job_id: str) -> None:
        await self.get_provider().pause(job_id)

    async def resume(self, job_id: str) -> None:
        await self.get_provider().resume(job_id)

    async def run_now(self, job_id: str) -> None:
        await self.get_provider().run_now(job_id)

    async def close(self) -> None:
        if callable(close := getattr(self.get_provider(), "close", None)):
            await close()
