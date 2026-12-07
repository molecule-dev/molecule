"""Named wearable providers and portable daily health-data records."""

from dataclasses import dataclass, field
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

WearableDate = str
type SleepStage = Literal[
    "awake", "light", "deep", "rem", "restless", "asleep", "unknown"
]
_BOND = "wearable"


class WearableDateRange(TypedDict):
    start: WearableDate
    end: WearableDate


@dataclass(frozen=True)
class UserConnection:
    userId: str
    providerAccountId: str
    accessToken: str = field(repr=False)
    refreshToken: str = field(repr=False)
    connectedAt: int
    expiresAt: int | None = None
    scopes: tuple[str, ...] | None = None


class WearableCredentialsStore(Protocol):
    async def read(self, user_id: str, provider_name: str) -> UserConnection | None: ...
    async def write(self, provider_name: str, connection: UserConnection) -> None: ...
    async def remove(self, user_id: str, provider_name: str) -> None: ...


class DailyActivity(TypedDict):
    date: WearableDate
    steps: int
    distanceMeters: float
    caloriesOut: float
    activeMinutes: float
    floors: NotRequired[float]
    elevationMeters: NotRequired[float]
    restingHeartRate: NotRequired[float]


class SleepStageSegment(TypedDict):
    stage: SleepStage
    start: str
    end: str
    durationSeconds: int


class SleepStageSummary(TypedDict, total=False):
    awakeMinutes: float
    lightMinutes: float
    deepMinutes: float
    remMinutes: float
    restlessMinutes: float


class SleepSession(TypedDict):
    id: str
    date: WearableDate
    start: str
    end: str
    timeInBedMinutes: float
    timeAsleepMinutes: float
    efficiency: NotRequired[float]
    isMainSleep: bool
    stageSummary: NotRequired[SleepStageSummary]
    segments: NotRequired[list[SleepStageSegment]]


class HeartRateZone(TypedDict):
    name: str
    minBpm: float
    maxBpm: float
    minutes: float
    caloriesOut: NotRequired[float]


class HeartRateSummary(TypedDict):
    date: WearableDate
    restingHeartRate: NotRequired[float]
    zones: NotRequired[list[HeartRateZone]]


class WeightEntry(TypedDict):
    recordedAt: str
    date: WearableDate
    weightKg: float
    bodyFatPercent: NotRequired[float]
    bmi: NotRequired[float]
    id: NotRequired[str]


@runtime_checkable
class WearableProvider(Protocol):
    @property
    def provider_name(self) -> str: ...
    async def get_daily_activity(
        self, user_id: str, date: WearableDate
    ) -> DailyActivity: ...
    async def get_daily_sleep(
        self, user_id: str, date: WearableDate
    ) -> list[SleepSession]: ...
    async def get_daily_heart_rate(
        self, user_id: str, date: WearableDate
    ) -> HeartRateSummary: ...
    async def get_weight(
        self, user_id: str, date_range: WearableDateRange
    ) -> list[WeightEntry]: ...
    async def connect(self, user_id: str, code: str) -> UserConnection: ...
    async def refresh_connection(self, user_id: str) -> UserConnection: ...
    async def disconnect(self, user_id: str) -> None: ...


class Wearables:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, name: str, provider: WearableProvider) -> None:
        self._bonds.bond(_BOND, name, provider)

    def get_provider(self, name: str) -> WearableProvider:
        if (provider := self.get_optional_provider(name)) is None:
            raise LookupError(
                f"Wearable provider {name!r} not configured. Register the provider first."
            )
        return provider

    def get_optional_provider(self, name: str) -> WearableProvider | None:
        provider = self._bonds.get(_BOND, name)
        if provider is not None and not isinstance(provider, WearableProvider):
            raise TypeError("The wearable bond must implement WearableProvider.")
        return provider

    def has_provider(self, name: str) -> bool:
        return self._bonds.is_bonded(_BOND, name)

    def list_providers(self) -> list[str]:
        return list(self._bonds.get_all(_BOND))
