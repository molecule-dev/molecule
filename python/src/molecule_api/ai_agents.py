"""App-scoped provider selection for bounded conversational tool use."""

from asyncio import Event
from collections.abc import Callable, Sequence
from typing import NotRequired, Protocol, TypedDict, overload, runtime_checkable
from weakref import WeakKeyDictionary

from molecule_api.ai import (
    AITool,
    CacheControl,
    ChatEvent,
    ChatMessage,
    Thinking,
    TokenUsage,
)
from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-agents"
_auto_promoted: WeakKeyDictionary[BondRegistry, int] = WeakKeyDictionary()


class AgentRunInput(TypedDict, total=False):
    task: str
    messages: Sequence[ChatMessage]
    system: str
    tools: Sequence[AITool]
    maxSteps: float
    model: str
    maxTokens: int
    provider: str
    temperature: float
    signal: Event
    onEvent: Callable[[ChatEvent], None]
    thinking: Thinking
    stream: bool
    cacheControl: CacheControl
    maxToolResultChars: float
    finalSynthesisOnBudgetExhaustion: bool


class AgentToolCall(TypedDict):
    id: str
    name: str
    input: object
    result: object
    isError: NotRequired[bool]


class AgentStep(TypedDict):
    toolCalls: list[AgentToolCall]
    text: NotRequired[str]


class AgentRunResult(TypedDict):
    output: str
    steps: list[AgentStep]
    usage: TokenUsage


@runtime_checkable
class AIAgentsProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def run(self, input: AgentRunInput) -> AgentRunResult: ...


def _provider(value: object) -> AIAgentsProvider:
    if not isinstance(value, AIAgentsProvider):
        raise TypeError("The AI agents bond must implement AIAgentsProvider")
    return value


class AIAgents:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    @overload
    def set_provider(self, provider: AIAgentsProvider, /) -> None: ...

    @overload
    def set_provider(self, name: str, provider: AIAgentsProvider, /) -> None: ...

    def set_provider(
        self,
        name_or_provider: str | AIAgentsProvider,
        provider: AIAgentsProvider | None = None,
        /,
    ) -> None:
        if isinstance(name_or_provider, str):
            if provider is None:
                raise TypeError("A named AI agents bond requires a provider")
            self.bonds.bond(BOND_TYPE, name_or_provider, provider)
            if not self.bonds.is_bonded(BOND_TYPE):
                self.bonds.bond(BOND_TYPE, provider)
                _auto_promoted[self.bonds] = id(provider)
        else:
            self.bonds.bond(BOND_TYPE, name_or_provider)
            _auto_promoted.pop(self.bonds, None)

    def get_provider(self) -> AIAgentsProvider | None:
        selected = self.bonds.get(BOND_TYPE)
        named = self.bonds.get_all(BOND_TYPE)
        if selected is not None:
            if len(named) > 1 and _auto_promoted.get(self.bonds) == id(selected):
                return None
            return _provider(selected)
        return _provider(next(iter(named.values()))) if len(named) == 1 else None

    def get_provider_by_name(self, name: str) -> AIAgentsProvider | None:
        selected = self.bonds.get(BOND_TYPE, name)
        return _provider(selected) if selected is not None else None

    def get_all_providers(self) -> dict[str, AIAgentsProvider]:
        return {
            name: _provider(value)
            for name, value in self.bonds.get_all(BOND_TYPE).items()
        }

    def has_provider(self, name: str | None = None) -> bool:
        return (
            self.get_provider() is not None
            if not name
            else self.bonds.is_bonded(BOND_TYPE, name)
        )

    def require_provider(self) -> AIAgentsProvider:
        provider = self.get_provider()
        if provider is not None:
            return provider
        if len(self.bonds.get_all(BOND_TYPE)) > 1:
            raise LookupError(
                "Multiple AI agents providers are bonded. Select one by name."
            )
        raise LookupError("AI agents provider is not configured")

    async def run(self, input: AgentRunInput) -> AgentRunResult:
        return await self.require_provider().run(input)
