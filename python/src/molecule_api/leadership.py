"""Application-scoped instance leadership and dedicated lock session contracts."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal, Protocol, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "instance-leadership"
type LeadershipState = Literal["follower", "leader", "stopped"]
type LeadershipHook = Callable[[], Awaitable[None] | None]


class LeaderLockSession(Protocol):
    async def try_lock(self) -> bool: ...
    async def release(self) -> None: ...
    def on_lost(self, handler: Callable[[], None]) -> None: ...


type LeaderLockFactory = Callable[[], Awaitable[LeaderLockSession]]


@dataclass(frozen=True)
class AcquireLeadership:
    on_acquired: LeadershipHook
    on_lost: LeadershipHook | None = None


@runtime_checkable
class InstanceLeadershipProvider(Protocol):
    def is_leader(self) -> bool: ...
    def state(self) -> LeadershipState: ...
    def acquire(self, options: AcquireLeadership) -> None: ...
    async def release(self) -> None: ...


class InstanceLeadership:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: InstanceLeadershipProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> InstanceLeadershipProvider:
        return self.bonds.require(BOND_TYPE, as_type=InstanceLeadershipProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def is_leader(self) -> bool:
        return self.has_provider() and self.get_provider().is_leader()

    def state(self) -> LeadershipState:
        return self.get_provider().state() if self.has_provider() else "follower"

    def acquire_leadership(self, options: AcquireLeadership) -> None:
        self.get_provider().acquire(options)

    async def release_leadership(self) -> None:
        if self.has_provider():
            await self.get_provider().release()
