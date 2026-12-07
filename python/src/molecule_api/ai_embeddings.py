"""App-scoped text and multimodal embedding contracts."""

from collections.abc import Sequence
from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "ai-embeddings"
type EmbeddingTask = Literal[
    "search",
    "question-answering",
    "fact-checking",
    "code-retrieval",
    "classification",
    "clustering",
    "similarity",
]
type EmbeddingInputType = Literal["query", "document"]
type EmbeddingModality = Literal["text", "image", "audio", "video"]


class MediaWithType(TypedDict):
    data: bytes | str
    mimeType: str


type EmbedMediaSource = bytes | str | MediaWithType


class EmbedContentInput(TypedDict, total=False):
    text: str
    image: EmbedMediaSource
    audio: EmbedMediaSource
    video: EmbedMediaSource


class EmbeddingOptions(TypedDict, total=False):
    model: str
    dimensions: int
    task: EmbeddingTask
    inputType: EmbeddingInputType


class EmbedParams(EmbeddingOptions):
    input: str | Sequence[str]


class EmbedContentParams(EmbeddingOptions):
    inputs: Sequence[EmbedContentInput]


class EmbeddingUsage(TypedDict):
    promptTokens: int
    totalTokens: int


class EmbeddingResult(TypedDict):
    embeddings: list[list[float]]
    model: str
    usage: EmbeddingUsage


class AIEmbeddingsConfig(TypedDict, total=False):
    apiKey: str
    defaultModel: str
    baseUrl: str


@runtime_checkable
class AIEmbeddingsProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def embed(self, params: EmbedParams) -> EmbeddingResult: ...

    async def embed_query(self, text: str) -> list[float]: ...

    async def embed_documents(self, texts: Sequence[str]) -> list[list[float]]: ...


@runtime_checkable
class MultimodalEmbeddingsProvider(AIEmbeddingsProvider, Protocol):
    @property
    def modalities(self) -> Sequence[EmbeddingModality]: ...

    async def embed_content(self, params: EmbedContentParams) -> EmbeddingResult: ...


class AIEmbeddings:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: AIEmbeddingsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AIEmbeddingsProvider | None:
        return self.require_provider() if self.has_provider() else None

    def require_provider(self) -> AIEmbeddingsProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, AIEmbeddingsProvider):
            raise TypeError(
                "The AI embeddings bond must implement AIEmbeddingsProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)
