"""App-scoped contracts for health-aware upstream selection."""

from collections.abc import Sequence
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "upstream-balancer"


class UpstreamMember(TypedDict):
    host: str
    port: int
    draining: NotRequired[bool]


class UpstreamBalancerPolicy(TypedDict, total=False):
    failureCooldownMs: float


@runtime_checkable
class UpstreamBalancerProvider(Protocol):
    @property
    def name(self) -> str: ...

    def pick[U: UpstreamMember](self, host: str, members: Sequence[U]) -> U: ...
    def pick_retry[U: UpstreamMember](
        self, host: str, avoid: U, members: Sequence[U]
    ) -> U: ...
    def note_failure(self, member: UpstreamMember) -> None: ...
    def note_success(self, member: UpstreamMember) -> None: ...
    def is_suspect(self, member: UpstreamMember) -> bool: ...
    def mark_draining(self, key: str) -> None: ...
    def clear_draining(self, key: str) -> None: ...
    def is_draining(self, member: UpstreamMember) -> bool: ...
    def reset(self) -> None: ...


class UpstreamBalancer:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: UpstreamBalancerProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> UpstreamBalancerProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, UpstreamBalancerProvider):
            raise TypeError(
                "The upstream-balancer bond must implement UpstreamBalancerProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def pick_upstream[U: UpstreamMember](self, host: str, members: Sequence[U]) -> U:
        return self.get_provider().pick(host, members)

    def pick_retry_upstream[U: UpstreamMember](
        self, host: str, avoid: U, members: Sequence[U]
    ) -> U:
        return self.get_provider().pick_retry(host, avoid, members)

    def note_upstream_failure(self, member: UpstreamMember) -> None:
        self.get_provider().note_failure(member)

    def note_upstream_success(self, member: UpstreamMember) -> None:
        self.get_provider().note_success(member)

    def upstream_suspect(self, member: UpstreamMember) -> bool:
        return self.get_provider().is_suspect(member)

    def mark_upstream_draining(self, key: str) -> None:
        self.get_provider().mark_draining(key)

    def clear_upstream_draining(self, key: str) -> None:
        self.get_provider().clear_draining(key)

    def upstream_draining(self, member: UpstreamMember) -> bool:
        return self.get_provider().is_draining(member)

    def reset(self) -> None:
        self.get_provider().reset()
