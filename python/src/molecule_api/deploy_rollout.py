"""Bond contracts for replacing deployment instances without interrupting traffic."""

from collections.abc import Awaitable, Callable, Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "deploy-rollout"
type RolloutStep = Literal[
    "create",
    "ready",
    "join",
    "leave",
    "drain",
    "destroy",
    "replace",
    "restore",
    "capacity",
    "cancelled",
]
type RolloutCancelProbe = Callable[[], bool | Awaitable[bool]]
type RolloutLog = Callable[[str], None | Awaitable[None]]
type RolloutSleep = Callable[[float], Awaitable[None]]


class RolloutInstance(TypedDict):
    id: str
    upstreamUrl: NotRequired[str]


class InstanceProvider[I: RolloutInstance](Protocol):
    async def create(self, index: int) -> I: ...
    async def wait_ready(self, instance: I, timeout_ms: int) -> bool: ...
    async def join(self, instance: I) -> None: ...
    async def leave(self, instance: I) -> None: ...
    async def drain(self, instance: I, drain_ms: int) -> None: ...
    async def destroy(self, instance: I) -> None: ...


class InPlaceInstanceProvider[I: RolloutInstance](Protocol):
    async def list(self) -> list[I]: ...
    async def is_serving(self, instance: I) -> bool: ...
    async def replace(self, instance: I) -> None: ...
    async def restore(self, instance: I) -> None: ...


class RolloutPolicy(TypedDict, total=False):
    replicas: float
    maxUnavailable: float
    minHealthy: float
    soakMs: float
    soakProbeMs: float
    soakGraceMs: float
    drainMs: float
    readinessTimeoutMs: float
    rollback: Literal["reverse", "none"]
    resume: bool


class RolloutFailure[I: RolloutInstance](TypedDict):
    instance: I
    step: RolloutStep
    error: Exception


class RolloutOutcome[I: RolloutInstance](TypedDict):
    status: Literal["completed", "aborted"]
    created: list[I]
    upstreams: list[I]
    retired: list[I]
    failures: list[RolloutFailure[I]]
    rolledBack: list[str]
    rollbackFailures: list[RolloutFailure[I]]


class InPlaceRolloutOutcome[I: RolloutInstance](TypedDict):
    applied: list[str]
    instances: list[I]


class RolloutOptions[I: RolloutInstance](TypedDict):
    provider: InstanceProvider[I]
    current: NotRequired[Sequence[I]]
    policy: NotRequired[RolloutPolicy]
    log: NotRequired[RolloutLog]
    isCancelled: NotRequired[RolloutCancelProbe]
    primaryServing: NotRequired[bool]
    now: NotRequired[Callable[[], float]]
    sleep: NotRequired[RolloutSleep]


class InPlaceRolloutOptions[I: RolloutInstance](TypedDict, total=False):
    machines: Sequence[I]
    provider: InPlaceInstanceProvider[I]
    apply: Callable[[I], Awaitable[None]]
    rollback: Callable[[I], Awaitable[None]]
    probeServing: Callable[[str], Awaitable[bool]]
    policy: RolloutPolicy
    betweenMs: float
    log: RolloutLog
    isCancelled: RolloutCancelProbe
    now: Callable[[], float]
    sleep: RolloutSleep


@runtime_checkable
class DeployRolloutProvider(Protocol):
    name: str

    async def run[I: RolloutInstance](
        self, options: RolloutOptions[I]
    ) -> RolloutOutcome[I]: ...
    async def run_in_place[I: RolloutInstance](
        self, options: InPlaceRolloutOptions[I]
    ) -> InPlaceRolloutOutcome[I]: ...


class DeployRollout:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: DeployRolloutProvider) -> None:
        self._bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> DeployRolloutProvider:
        provider = self._bonds.get(BOND_TYPE)
        if provider is None:
            raise LookupError("No deploy-rollout provider set. Bond one at startup.")
        if not isinstance(provider, DeployRolloutProvider):
            raise TypeError(
                "The deploy-rollout bond must implement both rollout methods"
            )
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(BOND_TYPE)

    async def run_rollout[I: RolloutInstance](
        self, options: RolloutOptions[I]
    ) -> RolloutOutcome[I]:
        return await self.get_provider().run(options)

    async def run_in_place_rollout[I: RolloutInstance](
        self, options: InPlaceRolloutOptions[I]
    ) -> InPlaceRolloutOutcome[I]:
        return await self.get_provider().run_in_place(options)
