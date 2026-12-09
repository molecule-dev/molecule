"""Application-scoped contracts for isolated development sandboxes."""

from collections.abc import AsyncIterable, Awaitable, Callable, Mapping
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18nProvider

BOND_TYPE = "code-sandbox"
type SandboxStatus = Literal["creating", "running", "sleeping", "stopped"]
type SandboxIdleAction = Literal["off", "stop", "suspend"]
type EgressFilterState = Literal["filtered", "open", "inconclusive"]


class SandboxResources(TypedDict):
    cpu: float
    cpuKind: NotRequired[Literal["shared", "performance"]]
    memoryMB: int
    diskMB: int
    pidsLimit: NotRequired[int]


class SandboxResourceChange(TypedDict, total=False):
    cpu: float
    cpuKind: Literal["shared", "performance"]
    memoryMB: int
    diskMB: int
    pidsLimit: int


class SandboxConfig(TypedDict):
    projectId: str
    region: NotRequired[str]
    image: NotRequired[str]
    env: NotRequired[Mapping[str, str]]
    volumeName: NotRequired[str]
    volumeMountPath: NotRequired[str]
    templateId: NotRequired[str]
    publishPorts: NotRequired[list[int]]
    labels: NotRequired[Mapping[str, str]]
    command: NotRequired[list[str]]
    restartPolicy: NotRequired[Literal["no", "on-failure", "always"]]
    selfDeliveredEnv: NotRequired[Mapping[str, str]]
    idleAction: NotRequired[SandboxIdleAction]
    resources: NotRequired[SandboxResources]


class ExecResult(TypedDict):
    stdout: str
    stderr: str
    exitCode: int


class ExecOptions(TypedDict, total=False):
    cwd: str
    timeout: float
    env: Mapping[str, str]


class TerminalSize(TypedDict):
    cols: int
    rows: int


class SpawnOptions(ExecOptions):
    pty: NotRequired[TerminalSize]


class SpawnHandle(Protocol):
    def write(self, data: str) -> None: ...
    def on_stdout(self, listener: Callable[[str], None]) -> None: ...
    def on_stderr(self, listener: Callable[[str], None]) -> None: ...
    def on_close(self, listener: Callable[[], None]) -> None: ...
    def kill(self) -> None: ...


class ResizableSpawnHandle(SpawnHandle, Protocol):
    def resize(self, size: TerminalSize) -> None: ...


class DirEntry(TypedDict):
    name: str
    type: Literal["file", "directory"]
    size: NotRequired[int]
    symlinkTarget: NotRequired[str]


class FileChangeEvent(TypedDict):
    type: Literal["create", "modify", "delete"]
    path: str


class HibernationOutcome(TypedDict):
    processesPreserved: bool
    mechanism: str
    detail: NotRequired[str]


@runtime_checkable
class Sandbox(Protocol):
    id: str
    status: SandboxStatus
    preview_url: str

    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    async def sleep(self) -> None: ...
    async def wake(self) -> None: ...
    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult: ...
    async def read_file(self, path: str) -> str: ...
    async def write_file(self, path: str, content: str) -> None: ...
    async def read_dir(self, path: str) -> list[DirEntry]: ...
    async def delete_file(self, path: str) -> None: ...
    def get_preview_url(self, port: int | None = None) -> str: ...
    def on_file_change(
        self, listener: Callable[[FileChangeEvent], None]
    ) -> Callable[[], None]: ...


class SandboxArchiveExportOptions(TypedDict):
    maxBytes: int
    maxArchiveBytes: NotRequired[int]
    timeoutMs: float


class SandboxArchiveDownload(Protocol):
    url: str
    expires_at: float

    async def dispose(self) -> None: ...


class SandboxDirectTransferOptions(SandboxArchiveExportOptions):
    is_cancelled: NotRequired[Callable[[], bool]]
    afterExtract: NotRequired[str]


@runtime_checkable
class SandboxArchiveReader(Protocol):
    async def read_file_bytes(self, path: str) -> bytes: ...
    async def export_files(self, path: str) -> AsyncIterable[bytes]: ...


class SandboxArchiveWriter(Protocol):
    async def write_file_bytes(self, path: str, data: bytes) -> None: ...
    async def import_files(self, path: str, archive: AsyncIterable[bytes]) -> None: ...


class SandboxArchiveSource(Protocol):
    async def export_archive(
        self, path: str, options: SandboxArchiveExportOptions
    ) -> SandboxArchiveDownload: ...


class SandboxArchiveDestination(Protocol):
    async def import_files_from(
        self,
        path: str,
        source: SandboxArchiveSource,
        source_path: str,
        options: SandboxDirectTransferOptions,
    ) -> bool: ...


class EgressVerdict(TypedDict):
    state: EgressFilterState
    detail: str
    remediation: NotRequired[str]


class SandboxTemplate(TypedDict):
    id: str
    ref: str
    createdAt: str
    sizeBytes: int | None
    label: NotRequired[str]
    inUse: bool


class CommitTemplateOptions(TypedDict):
    sandboxId: str
    templateId: str
    capturePaths: NotRequired[list[str]]
    label: NotRequired[str]


class ListTemplatesOptions(TypedDict, total=False):
    idPrefix: str


class PortMapping(TypedDict):
    sandboxPort: int
    host: str
    port: int


class SandboxDescriptor(TypedDict):
    id: str
    projectId: str | None
    status: SandboxStatus
    labels: dict[str, str]
    createdAt: str | None
    startedAt: str | None
    templateRef: str | None
    volumeName: str | None
    ports: list[PortMapping]


class SandboxQuery(TypedDict, total=False):
    labels: Mapping[str, str]
    statuses: list[SandboxStatus]
    projectId: str


class VolumeInfo(TypedDict):
    name: str
    attached: bool
    createdAt: str | None
    sizeBytes: int | None


class ListVolumesOptions(TypedDict, total=False):
    namePrefix: str
    attached: bool


class CapacityHeadroom(TypedDict, total=False):
    diskBytes: int
    inodes: int
    memoryBytes: int


class SandboxCapacity(TypedDict):
    admits: bool | None
    detail: str
    headroom: CapacityHeadroom


class ProductionHostingCapabilities(TypedDict):
    longLived: bool
    routable: bool


class SandboxActivation(TypedDict):
    command: list[str]
    idleAction: SandboxIdleAction


@runtime_checkable
class SandboxProvider(Protocol):
    async def create(self, config: SandboxConfig) -> Sandbox: ...
    async def get(self, sandbox_id: str) -> Sandbox | None: ...
    async def list(self, user_id: str) -> list[Sandbox]: ...
    async def destroy(self, sandbox_id: str) -> None: ...


class CodeSandbox:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: SandboxProvider, name: str | None = None) -> None:
        if name is None:
            self._bonds.bond(BOND_TYPE, provider)
        else:
            self._bonds.bond(BOND_TYPE, name, provider)

    def get_provider(self, name: str | None = None) -> SandboxProvider | None:
        provider = self._bonds.get(BOND_TYPE, name)
        if provider is not None and not isinstance(provider, SandboxProvider):
            raise TypeError("The code-sandbox bond must implement SandboxProvider")
        return provider

    def has_provider(self, name: str | None = None) -> bool:
        return self._bonds.is_bonded(BOND_TYPE, name)

    def require_provider(self, name: str | None = None) -> SandboxProvider:
        if (provider := self.get_provider(name)) is not None:
            return provider
        message = (
            "Code sandbox provider not configured. Bond a code-sandbox provider first."
        )
        i18n = self._bonds.get("i18n")
        if isinstance(i18n, I18nProvider):
            message = i18n.translate("codeSandbox.error.noProvider", default=message)
        if name is not None:
            message += f" (named provider: {name!r})"
        raise LookupError(message)


def sandbox_capability[T](
    sandbox: Sandbox | SandboxProvider, method: str
) -> Callable[..., Awaitable[T]] | None:
    """Detect a provider's optional operation without synthesizing unsupported capabilities."""
    candidate = getattr(sandbox, method, None)
    return candidate if callable(candidate) else None
