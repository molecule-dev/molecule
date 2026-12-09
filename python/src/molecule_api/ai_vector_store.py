"""App-scoped vector collection and similarity query contracts."""

from collections.abc import Mapping, Sequence
from sys import float_info
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-vector-store"
type DistanceMetric = Literal["cosine", "euclidean", "inner_product"]
type FilterOperator = Literal["eq", "ne", "gt", "gte", "lt", "lte", "in"]


class VectorRecord(TypedDict):
    id: str
    embedding: Sequence[float]
    metadata: NotRequired[Mapping[str, object]]
    content: NotRequired[str]


class VectorRecordInput(VectorRecord):
    pass


class VectorSearchResult(TypedDict):
    record: VectorRecord
    score: float


class MetadataFilter(TypedDict):
    field: str
    operator: FilterOperator
    value: str | float | bool | Sequence[str | float]


class VectorQueryParams(TypedDict):
    embedding: Sequence[float]
    collection: str
    topK: NotRequired[int]
    filter: NotRequired[Sequence[MetadataFilter]]
    minScore: NotRequired[float]


class VectorUpsertParams(TypedDict):
    collection: str
    records: Sequence[VectorRecordInput]


class VectorFetchParams(TypedDict):
    collection: str
    ids: Sequence[str]


class VectorDeleteParams(VectorFetchParams):
    pass


class CreateCollectionParams(TypedDict):
    name: str
    dimension: int
    metric: NotRequired[DistanceMetric]


class AIVectorStoreConfig(TypedDict, total=False):
    connectionString: str
    apiKey: str


def validate_dimension(dimension: int) -> None:
    if type(dimension) is not int or dimension < 1:
        raise ValueError("Vector dimension must be a positive integer")


def validate_embedding(embedding: Sequence[float], dimension: int) -> None:
    if len(embedding) != dimension:
        raise ValueError(
            f"Vector dimension mismatch. Expected {dimension}, got {len(embedding)}"
        )
    if any(
        type(value) not in (int, float)
        or not -float_info.max <= value <= float_info.max
        for value in embedding
    ):
        raise ValueError("Embeddings must contain only finite numbers")


@runtime_checkable
class AIVectorStoreProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def create_collection(self, params: CreateCollectionParams) -> None: ...
    async def delete_collection(self, name: str) -> None: ...
    async def list_collections(self) -> list[str]: ...
    async def upsert(self, params: VectorUpsertParams) -> None: ...
    async def query(self, params: VectorQueryParams) -> list[VectorSearchResult]: ...
    async def fetch(self, params: VectorFetchParams) -> list[VectorRecord]: ...
    async def delete(self, params: VectorDeleteParams) -> None: ...


class AIVectorStore:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AIVectorStoreProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AIVectorStoreProvider | None:
        return self.require_provider() if self.has_provider() else None

    def require_provider(self) -> AIVectorStoreProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, AIVectorStoreProvider):
            raise TypeError(
                "The vector store bond must implement AIVectorStoreProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)
