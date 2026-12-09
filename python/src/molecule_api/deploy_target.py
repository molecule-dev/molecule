"""Named application deployment targets and static release manifests."""

from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

DEPLOY_TARGET_BOND_TYPE = "deploy-target"
type DeployTargetHosts = Literal["static-files", "app-server"]
type DeployTargetPhase = Literal["building", "publishing"]
type DeployUnmatchedPaths = Literal["serve-index", "not-found"]


class DeployTargetFile(TypedDict):
    path: str
    body: bytes
    contentType: NotRequired[str]


class DeployRouting(TypedDict):
    basePath: str | None
    unmatchedPaths: DeployUnmatchedPaths


class DeployTargetRequest(TypedDict):
    siteId: str
    releaseId: str
    routing: DeployRouting
    files: NotRequired[Sequence[DeployTargetFile]]
    env: NotRequired[Mapping[str, str]]
    log: NotRequired[Callable[[str], None | Awaitable[None]]]
    onPhase: NotRequired[Callable[[DeployTargetPhase], None | Awaitable[None]]]
    isCancelled: NotRequired[Callable[[], bool | Awaitable[bool]]]


class HttpOrigin(TypedDict):
    kind: Literal["http-upstream"]
    url: str


class StaticOrigin(TypedDict):
    kind: Literal["static-files"]
    filesBaseUrl: str
    manifestUrl: str


type DeployOrigin = HttpOrigin | StaticOrigin


class DeployTargetRelease(TypedDict):
    target: str
    siteId: str
    releaseId: str
    origin: DeployOrigin
    url: str | None
    routing: DeployRouting
    fileCount: int
    bytes: int


class StaticSiteManifestEntry(TypedDict):
    contentType: str
    size: int
    etag: str


class StaticSiteManifest(TypedDict):
    format: Literal["molecule-static-site/1"]
    siteId: str
    releaseId: str
    publishedAt: str
    routing: DeployRouting
    files: dict[str, StaticSiteManifestEntry]


class DeployTargetRemoveOptions(TypedDict, total=False):
    keepReleaseIds: Sequence[str]


@runtime_checkable
class DeployTargetProvider(Protocol):
    @property
    def name(self) -> str: ...

    @property
    def hosts(self) -> DeployTargetHosts: ...

    async def deploy(self, request: DeployTargetRequest) -> DeployTargetRelease: ...

    async def remove(
        self, site_id: str, options: DeployTargetRemoveOptions | None = None
    ) -> None: ...


class DeployTargets:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, name: str, provider: DeployTargetProvider) -> None:
        self._bonds.bond(DEPLOY_TARGET_BOND_TYPE, name, provider)

    def get_provider(self, name: str) -> DeployTargetProvider | None:
        provider = self._bonds.get(DEPLOY_TARGET_BOND_TYPE, name)
        return provider if isinstance(provider, DeployTargetProvider) else None

    def has_provider(self, name: str) -> bool:
        return self.get_provider(name) is not None

    def require_provider(self, name: str) -> DeployTargetProvider:
        provider = self.get_provider(name)
        if provider is None:
            raise LookupError(f"No deploy target is bonded as {name!r}.")
        return provider

    def list_providers(self) -> dict[str, DeployTargetProvider]:
        return {
            name: provider
            for name, provider in self._bonds.get_all(DEPLOY_TARGET_BOND_TYPE).items()
            if isinstance(provider, DeployTargetProvider)
        }
