"""Agent runtime contract with separate task input and per-run credentials."""

from asyncio import Event
from collections.abc import Callable, Mapping
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.code_sandbox import SandboxProvider

BOND_TYPE = "agent-runtime"


class AgentRunSpec(TypedDict):
    repoUrl: str
    instructions: str
    baseBranch: NotRequired[str]
    timeoutMs: NotRequired[float]
    allowedHosts: NotRequired[list[str]]
    model: NotRequired[str]


class AgentRunOptions(TypedDict):
    env: Mapping[str, str]
    onLog: NotRequired[Callable[[str], None]]
    signal: NotRequired[Event]


class AgentRunUsage(TypedDict):
    inputTokens: int
    outputTokens: int
    cacheReadTokens: NotRequired[int]
    cacheCreationTokens: NotRequired[int]


class AgentRunArtifact(TypedDict):
    exitStatus: Literal["completed", "failed", "cancelled", "timeout"]
    patch: str
    logs: str
    usage: NotRequired[AgentRunUsage]
    sandboxId: NotRequired[str]
    computeMs: NotRequired[float]


class AgentRunConfig(TypedDict, total=False):
    timeoutMs: float


@runtime_checkable
class AgentRuntimeProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def run(
        self, spec: AgentRunSpec, options: AgentRunOptions
    ) -> AgentRunArtifact: ...


@runtime_checkable
class SandboxAwareAgentRuntime(Protocol):
    def set_default_sandbox_provider(
        self, get_provider: Callable[[], SandboxProvider]
    ) -> None: ...


class AgentRun:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AgentRuntimeProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AgentRuntimeProvider | None:
        provider = self.bonds.get(BOND_TYPE)
        if provider is None:
            return None
        if not isinstance(provider, AgentRuntimeProvider):
            raise TypeError(
                "The agent runtime bond must implement AgentRuntimeProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def require_provider(self) -> AgentRuntimeProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError("Agent runtime provider is not configured")
        return provider

    async def run(
        self, spec: AgentRunSpec, options: AgentRunOptions
    ) -> AgentRunArtifact:
        return await self.require_provider().run(spec, options)
