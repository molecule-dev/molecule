"""Provider contract and registry-backed operations for full-text search."""

from collections.abc import Sequence
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "search"
type FieldType = Literal["text", "keyword", "number", "boolean", "date", "geo"]
type SortDirection = Literal["asc", "desc"]
type Document = dict[str, object]


class IndexSchema(TypedDict):
    fields: dict[str, FieldType]
    searchableFields: NotRequired[Sequence[str]]
    filterableFields: NotRequired[Sequence[str]]
    sortableFields: NotRequired[Sequence[str]]


class IndexDocument(TypedDict):
    id: str
    document: Document


class BulkIndexResult(TypedDict):
    indexed: int
    failed: int
    errors: dict[str, str]


class SortField(TypedDict):
    field: str
    direction: SortDirection


class SearchQuery(TypedDict):
    """An empty or whitespace-only query browses the matching index documents."""

    text: str
    filters: NotRequired[dict[str, object]]
    facets: NotRequired[Sequence[str]]
    sort: NotRequired[Sequence[SortField]]
    page: NotRequired[int]
    perPage: NotRequired[int]
    highlight: NotRequired[bool]


class FacetCount(TypedDict):
    value: str
    count: int


class SearchHit(TypedDict):
    id: str
    score: float
    document: Document
    highlights: NotRequired[dict[str, list[str]]]


class SearchResult(TypedDict):
    hits: list[SearchHit]
    total: int
    page: int
    perPage: int
    facets: NotRequired[dict[str, list[FacetCount]]]
    processingTimeMs: int


class SuggestOptions(TypedDict, total=False):
    limit: int
    fields: Sequence[str]
    fuzzy: bool


class Suggestion(TypedDict):
    text: str
    score: float
    highlighted: NotRequired[str]


@runtime_checkable
class SearchProvider(Protocol):
    """Operations supplied by each search bond."""

    async def create_index(
        self, name: str, schema: IndexSchema | None = None
    ) -> None: ...
    async def delete_index(self, name: str) -> None: ...
    async def index(self, name: str, id: str, document: Document) -> None: ...
    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult: ...
    async def search(self, name: str, query: SearchQuery) -> SearchResult: ...
    async def delete(self, name: str, id: str) -> None: ...
    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]: ...
    async def get_document(self, name: str, id: str) -> Document | None: ...


class Search:
    """Resolve search operations through the active application's bond registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: SearchProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> SearchProvider:
        return self.bonds.require(BOND_TYPE, as_type=SearchProvider)

    async def create_index(self, name: str, schema: IndexSchema | None = None) -> None:
        await self.get_provider().create_index(name, schema)

    async def delete_index(self, name: str) -> None:
        await self.get_provider().delete_index(name)

    async def index(self, name: str, id: str, document: Document) -> None:
        await self.get_provider().index(name, id, document)

    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult:
        return await self.get_provider().bulk_index(name, documents)

    async def search(self, name: str, query: SearchQuery) -> SearchResult:
        return await self.get_provider().search(name, query)

    async def delete_document(self, name: str, id: str) -> None:
        await self.get_provider().delete(name, id)

    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]:
        return await self.get_provider().suggest(name, query, options)

    async def get_document(self, name: str, id: str) -> Document | None:
        return await self.get_provider().get_document(name, id)
