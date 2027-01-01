"""Registry contracts for model-agnostic classification and summarization."""

from asyncio import Event
from typing import (
    Literal,
    NotRequired,
    Protocol,
    TypedDict,
    cast,
    overload,
    runtime_checkable,
)

from molecule_api.ai import TokenUsage
from molecule_api.bond import BondRegistry


class ClassifyInput(TypedDict):
    text: str
    labels: list[str]
    multiLabel: NotRequired[bool]
    instructions: NotRequired[str]
    model: NotRequired[str]
    provider: NotRequired[str]
    signal: NotRequired[Event]


class LabelScore(TypedDict):
    label: str
    score: float


class ClassifyResult(TypedDict):
    labels: list[LabelScore]
    top: str
    usage: NotRequired[TokenUsage]


class SummarizeConstraints(TypedDict):
    maxLength: NotRequired[int]
    maxWords: NotRequired[int]
    maxCharacters: NotRequired[int]
    sentences: NotRequired[int]
    maxAttempts: int


class SummarizeInput(TypedDict):
    text: str
    maxLength: NotRequired[int]
    maxWords: NotRequired[int]
    maxCharacters: NotRequired[int]
    sentences: NotRequired[int]
    attempts: NotRequired[int]
    format: NotRequired[Literal["paragraph", "bullets", "tldr"]]
    focus: NotRequired[str]
    model: NotRequired[str]
    provider: NotRequired[str]
    signal: NotRequired[Event]


class SummarizeResult(TypedDict):
    summary: str
    usage: NotRequired[TokenUsage]
    withinCap: NotRequired[bool]
    attempts: NotRequired[int]
    constraints: NotRequired[SummarizeConstraints]
    prompt: NotRequired[str]
    model: NotRequired[str]


@runtime_checkable
class ClassificationProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def classify(self, data: ClassifyInput) -> ClassifyResult: ...


@runtime_checkable
class SummarizationProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def summarize(self, data: SummarizeInput) -> SummarizeResult: ...


@runtime_checkable
class TextTaskBondsAware(Protocol):
    def set_default_text_task_bonds(self, bonds: BondRegistry) -> None: ...


class _NamedProviderSelection[Provider]:
    def __init__(
        self,
        bonds: BondRegistry,
        category: str,
        provider_type: type,
    ) -> None:
        self.bonds, self.category, self.provider_type = bonds, category, provider_type

    def _provider(self, value: object | None) -> Provider | None:
        if value is None:
            return None
        if isinstance(value, self.provider_type):
            return cast(Provider, value)
        raise TypeError(
            f"The {self.category} bond must implement {self.provider_type.__name__}"
        )

    @overload
    def set_provider(self, provider: Provider, /) -> None: ...

    @overload
    def set_provider(self, name: str, provider: Provider, /) -> None: ...

    def set_provider(
        self, name_or_provider: str | Provider, provider: Provider | None = None, /
    ) -> None:
        if isinstance(name_or_provider, str):
            if provider is None:
                raise TypeError("A named text task bond requires a provider")
            self.bonds.bond(self.category, name_or_provider, provider)
            if not self.bonds.is_bonded(self.category):
                self.bonds.bond(self.category, provider)
        else:
            self.bonds.bond(self.category, name_or_provider)

    def get_provider(self) -> Provider | None:
        instance = self.bonds.get(self.category)
        if instance is not None:
            return self._provider(instance)
        named = self.bonds.get_all(self.category)
        return self._provider(next(iter(named.values()))) if len(named) == 1 else None

    def get_provider_by_name(self, name: str) -> Provider | None:
        return self._provider(self.bonds.get(self.category, name))

    def get_all_providers(self) -> dict[str, Provider]:
        return {
            name: provider
            for name, value in self.bonds.get_all(self.category).items()
            if (provider := self._provider(value)) is not None
        }

    def has_provider(self, name: str | None = None) -> bool:
        return (
            self.get_provider() is not None
            if name is None
            else self.bonds.is_bonded(self.category, name)
        )

    def require_provider(self) -> Provider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError(f"Bond a default {self.category} provider before use")
        return provider


class AIClassification(_NamedProviderSelection[ClassificationProvider]):
    def __init__(self, bonds: BondRegistry) -> None:
        super().__init__(bonds, "ai-classification", ClassificationProvider)

    async def classify(self, data: ClassifyInput) -> ClassifyResult:
        return await self.require_provider().classify(data)


class AISummarization(_NamedProviderSelection[SummarizationProvider]):
    def __init__(self, bonds: BondRegistry) -> None:
        super().__init__(bonds, "ai-summarization", SummarizationProvider)

    async def summarize(self, data: SummarizeInput) -> SummarizeResult:
        return await self.require_provider().summarize(data)
