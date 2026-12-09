"""Composition of an embedding model and a vector store for corpus retrieval."""

from collections.abc import Mapping, Sequence
from typing import NotRequired, TypedDict

from molecule_api.ai_embeddings import AIEmbeddings
from molecule_api.ai_vector_store import (
    AIVectorStore,
    MetadataFilter,
    VectorQueryParams,
    VectorRecord,
    validate_dimension,
    validate_embedding,
)
from molecule_api.bond import BondRegistry


class SemanticDocument(TypedDict):
    id: str
    text: str
    metadata: NotRequired[Mapping[str, object]]


class IndexDocumentsParams(TypedDict):
    collection: str
    documents: Sequence[SemanticDocument]
    model: NotRequired[str]


class IndexResult(TypedDict):
    indexed: int
    dimension: int


class SearchParams(TypedDict):
    collection: str
    query: str
    topK: NotRequired[int]
    filter: NotRequired[Sequence[MetadataFilter]]
    minScore: NotRequired[float]
    model: NotRequired[str]


class SearchHit(TypedDict):
    id: str
    score: float
    metadata: NotRequired[Mapping[str, object]]
    content: NotRequired[str]


class RemoveDocumentsParams(TypedDict):
    collection: str
    ids: Sequence[str]


class SemanticSearch:
    def __init__(self, bonds: BondRegistry) -> None:
        self._embeddings = AIEmbeddings(bonds)
        self._vectors = AIVectorStore(bonds)

    async def index_documents(self, params: IndexDocumentsParams) -> IndexResult:
        documents = params["documents"]
        if not documents:
            return {"indexed": 0, "dimension": 0}
        embeddings = self._embeddings.require_provider()
        store = self._vectors.require_provider()
        texts = [document["text"] for document in documents]
        if model := params.get("model"):
            vectors = (await embeddings.embed({"input": texts, "model": model}))[
                "embeddings"
            ]
        else:
            vectors = await embeddings.embed_documents(texts)
        if len(vectors) != len(documents):
            raise ValueError("The embedding count did not match the corpus size")
        dimension = len(vectors[0])
        validate_dimension(dimension)
        records = []
        for document, vector in zip(documents, vectors, strict=True):
            validate_embedding(vector, dimension)
            record: VectorRecord = {
                "id": document["id"],
                "embedding": vector,
                "content": document["text"],
            }
            if "metadata" in document:
                record["metadata"] = document["metadata"]
            records.append(record)
        collection = params["collection"]
        if collection not in await store.list_collections():
            await store.create_collection(
                {"name": collection, "dimension": dimension, "metric": "cosine"}
            )
        await store.upsert({"collection": collection, "records": records})
        return {"indexed": len(records), "dimension": dimension}

    async def search(self, params: SearchParams) -> list[SearchHit]:
        embeddings = self._embeddings.require_provider()
        store = self._vectors.require_provider()
        query = params["query"]
        if model := params.get("model"):
            vectors = (await embeddings.embed({"input": query, "model": model}))[
                "embeddings"
            ]
            if len(vectors) != 1:
                raise ValueError("Expected one embedding for a semantic query")
            vector = vectors[0]
        else:
            vector = await embeddings.embed_query(query)
        request: VectorQueryParams = {
            "collection": params["collection"],
            "embedding": vector,
        }
        if "topK" in params:
            request["topK"] = params["topK"]
        if "filter" in params:
            request["filter"] = params["filter"]
        if "minScore" in params:
            request["minScore"] = params["minScore"]
        hits = []
        for item in await store.query(request):
            record = item["record"]
            hit: SearchHit = {"id": record["id"], "score": item["score"]}
            if "metadata" in record:
                hit["metadata"] = record["metadata"]
            if "content" in record:
                hit["content"] = record["content"]
            hits.append(hit)
        return hits

    async def remove_documents(self, params: RemoveDocumentsParams) -> None:
        await self._vectors.require_provider().delete(params)
