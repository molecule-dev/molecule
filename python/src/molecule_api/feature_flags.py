"""Provider contract and registry-backed feature flag operations."""

from collections.abc import Sequence
from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "feature-flags"
type FlagOperator = Literal["eq", "neq", "in", "notIn", "gt", "lt"]


class FlagRule(TypedDict):
    attribute: str
    operator: FlagOperator
    value: object


class FlagContext(TypedDict, total=False):
    userId: str
    attributes: dict[str, object]


class FeatureFlagUpdate(TypedDict):
    name: str
    enabled: bool
    description: NotRequired[str]
    rules: NotRequired[list[FlagRule]]
    percentage: NotRequired[int]


class FeatureFlag(FeatureFlagUpdate):
    createdAt: datetime
    updatedAt: datetime


@runtime_checkable
class FeatureFlagProvider(Protocol):
    """Targeting, persistence, and evaluation operations supplied by feature flag bonds."""

    async def is_enabled(
        self, name: str, context: FlagContext | None = None
    ) -> bool: ...
    async def get_flag(self, name: str) -> FeatureFlag | None: ...
    async def set_flag(self, flag: FeatureFlagUpdate) -> FeatureFlag: ...
    async def get_all_flags(self) -> list[FeatureFlag]: ...
    async def delete_flag(self, name: str) -> None: ...
    async def evaluate_for_user(
        self, user_id: str, flags: Sequence[str] | None = None
    ) -> dict[str, bool]: ...


class FeatureFlags:
    """Resolve feature flag operations through the active application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: FeatureFlagProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> FeatureFlagProvider:
        return self.bonds.require(BOND_TYPE, as_type=FeatureFlagProvider)

    async def is_enabled(self, name: str, context: FlagContext | None = None) -> bool:
        return await self.get_provider().is_enabled(name, context)

    async def get_flag(self, name: str) -> FeatureFlag | None:
        return await self.get_provider().get_flag(name)

    async def set_flag(self, flag: FeatureFlagUpdate) -> FeatureFlag:
        return await self.get_provider().set_flag(flag)

    async def get_all_flags(self) -> list[FeatureFlag]:
        return await self.get_provider().get_all_flags()

    async def delete_flag(self, name: str) -> None:
        await self.get_provider().delete_flag(name)

    async def evaluate_for_user(
        self, user_id: str, flags: Sequence[str] | None = None
    ) -> dict[str, bool]:
        return await self.get_provider().evaluate_for_user(user_id, flags)
