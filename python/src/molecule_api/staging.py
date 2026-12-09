"""Staging driver contract and branch slug normalization."""

import re
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type StagingType = Literal["staging", "preview", "development", "production"]
type LogService = Literal["api", "app", "all"]
_BOND = "staging"


class StagingEnvironment(TypedDict):
    slug: str
    branch: str
    type: StagingType
    name: str
    createdAt: str
    apiUrl: NotRequired[str]
    appUrl: NotRequired[str]
    driver: str
    driverMeta: NotRequired[dict[str, object]]


class PortRange(TypedDict):
    start: int
    end: int


class StagingDriverConfig(TypedDict):
    name: str
    projectPath: str
    portRange: NotRequired[PortRange]
    envOverrides: NotRequired[dict[str, str]]


class EnvironmentUrls(TypedDict, total=False):
    api: str
    app: str


class ServiceHealth(TypedDict):
    status: str
    latencyMs: NotRequired[int]


class EnvironmentHealth(TypedDict):
    healthy: bool
    api: NotRequired[ServiceHealth]
    app: NotRequired[ServiceHealth]


class EnvironmentLogs(TypedDict):
    lines: list[str]
    service: LogService


class LogOptions(TypedDict, total=False):
    service: LogService
    tail: int
    follow: bool


class Prerequisites(TypedDict):
    met: bool
    missing: list[str]


@runtime_checkable
class StagingDriver(Protocol):
    @property
    def name(self) -> str: ...
    async def check_prerequisites(self) -> Prerequisites: ...
    async def up(
        self, env: StagingEnvironment, config: StagingDriverConfig
    ) -> EnvironmentUrls: ...
    async def down(
        self, env: StagingEnvironment, config: StagingDriverConfig
    ) -> None: ...
    async def health(
        self, env: StagingEnvironment, config: StagingDriverConfig
    ) -> EnvironmentHealth: ...
    async def logs(
        self,
        env: StagingEnvironment,
        config: StagingDriverConfig,
        options: LogOptions | None = None,
    ) -> EnvironmentLogs: ...
    async def list(self, config: StagingDriverConfig) -> list[StagingEnvironment]: ...


class Staging:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, driver: StagingDriver) -> None:
        self._bonds.bond(_BOND, driver)

    def get_provider(self) -> StagingDriver | None:
        provider = self._bonds.get(_BOND)
        if provider is not None and not isinstance(provider, StagingDriver):
            raise TypeError("The staging bond must implement StagingDriver.")
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)


def branch_to_slug(branch: str, max_length: int = 40) -> str:
    branch = branch.lower().removeprefix("refs/heads/")
    normalized = re.sub(r"[^a-z0-9]+", "-", branch).strip("-")
    return normalized[:max_length].removesuffix("-")
