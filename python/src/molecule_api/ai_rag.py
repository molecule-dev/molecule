"""App-scoped retrieval-augmented generation contracts."""

from asyncio import Event
from collections.abc import Mapping
from typing import NotRequired, Protocol, TypedDict, overload, runtime_checkable

from molecule_api.ai import TokenUsage
from molecule_api.bond import BondRegistry
from molecule_api.semantic_search import (
    IndexDocumentsParams,
    IndexResult,
    RemoveDocumentsParams,
    SearchHit,
    SearchParams,
    SemanticDocument,
)

BOND_TYPE = "ai-rag"
RagDocument = SemanticDocument
IngestInput = IndexDocumentsParams
IngestResult = IndexResult
RemoveInput = RemoveDocumentsParams
type AIRagConfig = Mapping[str, object]


class RagQueryInput(SearchParams):
    system: NotRequired[str]
    provider: NotRequired[str]
    signal: NotRequired[Event]


class RagQueryResult(TypedDict):
    answer: str
    sources: list[SearchHit]
    usage: NotRequired[TokenUsage]


@runtime_checkable
class AIRagProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def ingest(self, params: IngestInput) -> IngestResult: ...
    async def query(self, params: RagQueryInput) -> RagQueryResult: ...
    async def remove(self, params: RemoveInput) -> None: ...


@runtime_checkable
class RagBondsAware(Protocol):
    def set_default_rag_bonds(self, bonds: BondRegistry) -> None: ...


class AIRag:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    @overload
    def set_provider(self, provider: AIRagProvider, /) -> None: ...

    @overload
    def set_provider(self, name: str, provider: AIRagProvider, /) -> None: ...

    def set_provider(
        self,
        name_or_provider: str | AIRagProvider,
        provider: AIRagProvider | None = None,
        /,
    ) -> None:
        if isinstance(name_or_provider, str):
            if provider is None:
                raise TypeError("A named RAG bond requires a provider")
            self.bonds.bond(BOND_TYPE, name_or_provider, provider)
            if not self.bonds.is_bonded(BOND_TYPE):
                self.bonds.bond(BOND_TYPE, provider)
        else:
            self.bonds.bond(BOND_TYPE, name_or_provider)

    @staticmethod
    def _provider(value: object | None) -> AIRagProvider | None:
        if value is None:
            return None
        if isinstance(value, AIRagProvider):
            return value
        raise TypeError("The ai-rag bond must implement AIRagProvider")

    def get_provider(self) -> AIRagProvider | None:
        if (provider := self.bonds.get(BOND_TYPE)) is not None:
            return self._provider(provider)
        named = self.bonds.get_all(BOND_TYPE)
        return self._provider(next(iter(named.values()))) if len(named) == 1 else None

    def get_provider_by_name(self, name: str) -> AIRagProvider | None:
        return self._provider(self.bonds.get(BOND_TYPE, name))

    def get_all_providers(self) -> dict[str, AIRagProvider]:
        return {
            name: provider
            for name, value in self.bonds.get_all(BOND_TYPE).items()
            if (provider := self._provider(value)) is not None
        }

    def has_provider(self, name: str | None = None) -> bool:
        return self.bonds.is_bonded(BOND_TYPE, name)

    def require_provider(self) -> AIRagProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError(
                "AI RAG provider not configured. Bond an ai-rag provider first."
            )
        return provider
