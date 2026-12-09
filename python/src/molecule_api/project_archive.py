"""Project archive contracts and app-scoped archive and state provider registries."""

from collections.abc import Callable, Sequence
from os import PathLike
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

ARCHIVE_FORMAT_VERSION = 3
_ARCHIVE = "project-archive"
_EXTERNAL = "project-archive-external-state"


class ArchivePart(TypedDict):
    path: str
    content: bytes
    mode: NotRequired[int]
    kind: NotRequired[str]
    meta: NotRequired[dict[str, str]]


class ArchiveInput(TypedDict):
    projectId: str
    parts: Sequence[ArchivePart]
    metadata: NotRequired[dict[str, str]]
    minParts: NotRequired[int]
    requiredPaths: NotRequired[Sequence[str]]


class ArchivePartsDigest(TypedDict):
    count: int
    bytes: int
    sha256: str


class ArchiveManifestEntry(TypedDict):
    path: str
    bytes: int
    kind: NotRequired[str]
    meta: NotRequired[dict[str, str]]


class ArchiveManifest(TypedDict):
    formatVersion: int
    projectId: str
    createdAt: str
    parts: ArchivePartsDigest
    entries: Sequence[ArchiveManifestEntry]
    metadata: NotRequired[dict[str, str]]


class ArchiveVerification(TypedDict):
    downloaded: bool
    checksumMatched: bool
    manifestParsed: bool
    entriesMatched: bool
    digestMatched: bool
    error: NotRequired[str]


class ArchiveResult(TypedDict):
    projectId: str
    storageId: str
    manifest: ArchiveManifest
    bytes: int
    verified: bool
    verification: ArchiveVerification


class RestoreInput(TypedDict):
    projectId: str
    storageId: str


class RestoreResult(TypedDict):
    projectId: str
    manifest: ArchiveManifest
    parts: list[ArchivePart]


class ArchiveStatus(TypedDict):
    projectId: str
    storageId: str
    archivedAt: str
    bytes: int
    manifest: ArchiveManifest


@runtime_checkable
class ProjectArchiveProvider(Protocol):
    async def archive(self, request: ArchiveInput) -> ArchiveResult: ...
    async def restore(self, request: RestoreInput) -> RestoreResult: ...
    async def status(self, storage_id: str) -> ArchiveStatus | None: ...
    async def remove(self, storage_id: str) -> None: ...


@runtime_checkable
class ArchiveBondsAware(Protocol):
    def set_default_archive_bonds(self, bonds: BondRegistry) -> None: ...


class ProjectExternalStateRecord(TypedDict):
    kind: str
    id: str
    part: NotRequired[str]
    detail: NotRequired[dict[str, str | float | bool | None]]


class ProjectExternalStateCapture(TypedDict):
    parts: list[ArchivePart]
    records: list[ProjectExternalStateRecord]


class ProjectExternalStateCaptureInput(TypedDict):
    projectId: str
    workDir: str | PathLike[str]


class ProjectExternalStateRestoreInput(TypedDict):
    projectId: str
    records: Sequence[ProjectExternalStateRecord]
    partPath: Callable[[str], str | PathLike[str]]


@runtime_checkable
class ProjectExternalStateProvider(Protocol):
    @property
    def kind(self) -> str: ...

    async def capture(
        self, request: ProjectExternalStateCaptureInput
    ) -> ProjectExternalStateCapture: ...
    async def restore(self, request: ProjectExternalStateRestoreInput) -> None: ...


class ProjectArchives:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: ProjectArchiveProvider) -> None:
        self._bonds.bond(_ARCHIVE, provider)

    def get_provider(self) -> ProjectArchiveProvider | None:
        provider = self._bonds.get(_ARCHIVE)
        return provider if isinstance(provider, ProjectArchiveProvider) else None

    def has_provider(self) -> bool:
        return self.get_provider() is not None

    def require_provider(self) -> ProjectArchiveProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError(
                "ProjectArchive provider not configured. Register one first."
            )
        return provider

    def set_external_state_provider(
        self, provider: ProjectExternalStateProvider
    ) -> None:
        self._bonds.bond(_EXTERNAL, provider.kind, provider)

    def get_external_state_providers(self) -> dict[str, ProjectExternalStateProvider]:
        return {
            name: provider
            for name, provider in self._bonds.get_all(_EXTERNAL).items()
            if isinstance(provider, ProjectExternalStateProvider)
        }

    def get_external_state_provider(
        self, kind: str
    ) -> ProjectExternalStateProvider | None:
        provider = self._bonds.get(_EXTERNAL, kind)
        return provider if isinstance(provider, ProjectExternalStateProvider) else None

    def has_external_state_providers(self) -> bool:
        return bool(self.get_external_state_providers())
