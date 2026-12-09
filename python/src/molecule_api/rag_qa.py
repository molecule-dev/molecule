"""Overlapping document chunks and grounded Q&A over the app's vector store."""

from collections.abc import Mapping, Sequence
from typing import NotRequired, TypedDict

from molecule_api.ai import AI, ChatParams
from molecule_api.ai_embeddings import AIEmbeddings
from molecule_api.ai_vector_store import (
    AIVectorStore,
    MetadataFilter,
    VectorQueryParams,
    VectorRecord,
)
from molecule_api.bond import BondRegistry

_NO_SOURCES = "I don't know based on the provided sources."
_GROUND_PROMPT = """You are a helpful assistant answering questions using ONLY the provided context.

If the answer is not in the context, say "I don't know based on the provided sources."

Cite source excerpts by their [number] in the answer when relevant.

Context:
{{CONTEXT}}

Question: {{QUESTION}}

Answer:"""
_JS_WHITESPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


class Chunk(TypedDict):
    id: str
    text: str
    metadata: NotRequired[Mapping[str, object]]


class RetrievalHit(Chunk):
    score: float


class GroundedAnswer(TypedDict):
    answer: str
    sources: list[RetrievalHit]
    contextTokens: NotRequired[int]


class ChunkOptions(TypedDict, total=False):
    maxChars: int
    overlap: int
    preferParagraphs: bool


class IndexDocumentParams(TypedDict):
    collection: str
    documentId: str
    text: str
    metadata: NotRequired[Mapping[str, object]]
    chunking: NotRequired[ChunkOptions]


class DeleteDocumentParams(TypedDict):
    collection: str
    documentId: str
    maxChunks: NotRequired[int]


class RetrieveParams(TypedDict):
    collection: str
    query: str
    topK: NotRequired[int]
    filter: NotRequired[Sequence[MetadataFilter]]


class AnswerQuestionParams(TypedDict):
    collection: str
    question: str
    topK: NotRequired[int]
    filter: NotRequired[Sequence[MetadataFilter]]
    promptTemplate: NotRequired[str]
    model: NotRequired[str]
    temperature: NotRequired[float]


def chunk_text(text: str, options: ChunkOptions | None = None) -> list[str]:
    settings: ChunkOptions = options or {}
    maximum, overlap = settings.get("maxChars", 1000), settings.get("overlap", 200)
    if maximum < 1 or overlap < 0:
        raise ValueError("Chunk size must be positive and overlap must be nonnegative")
    encoded = text.encode("utf-16-le", errors="surrogatepass")
    if len(encoded) // 2 <= maximum:
        return [text]
    units = "".join(
        chr(low | high << 8)
        for low, high in zip(encoded[::2], encoded[1::2], strict=True)
    )
    chunks = []
    cursor = 0
    while cursor < len(units):
        end = min(cursor + maximum, len(units))
        if end < len(units):
            para_end = (
                units.rfind("\n\n", 0, end + 2)
                if settings.get("preferParagraphs", True)
                else -1
            )
            sentence_end = max(
                units.rfind(stop, 0, end + 2) for stop in (". ", "! ", "? ")
            )
            if para_end > cursor + maximum / 2:
                end = para_end
            elif sentence_end > cursor + maximum / 2:
                end = sentence_end + 1
        if chunk := units[cursor:end].strip(_JS_WHITESPACE):
            chunks.append(
                chunk.encode("utf-16-le", errors="surrogatepass").decode(
                    "utf-16-le", errors="surrogatepass"
                )
            )
        if end >= len(units):
            break
        cursor = max(end - overlap, cursor + 1)
    return chunks


class RagQA:
    def __init__(self, bonds: BondRegistry) -> None:
        self._embeddings = AIEmbeddings(bonds)
        self._vectors = AIVectorStore(bonds)
        self._ai = AI(bonds)

    async def index_document(self, params: IndexDocumentParams) -> list[str]:
        embeddings = self._embeddings.require_provider()
        vectors = self._vectors.require_provider()
        chunks = chunk_text(params["text"], params.get("chunking"))
        if not chunks:
            return []
        features = await embeddings.embed_documents(chunks)
        if len(features) != len(chunks):
            raise ValueError("The embedding count did not match the chunk count")
        records = []
        document_id = params["documentId"]
        for index, (text, embedding) in enumerate(zip(chunks, features, strict=True)):
            record: VectorRecord = {
                "id": f"{document_id}::{index}",
                "embedding": embedding,
                "content": text,
                "metadata": {
                    **params.get("metadata", {}),
                    "document_id": document_id,
                    "chunk_index": index,
                },
            }
            records.append(record)
        await vectors.upsert({"collection": params["collection"], "records": records})
        return [record["id"] for record in records]

    async def delete_document(self, params: DeleteDocumentParams) -> None:
        store = self._vectors.require_provider()
        document_id = params["documentId"]
        ids = [
            f"{document_id}::{index}" for index in range(params.get("maxChunks", 1000))
        ]
        await store.delete({"collection": params["collection"], "ids": ids})

    async def retrieve(self, params: RetrieveParams) -> list[RetrievalHit]:
        provider = self._embeddings.require_provider()
        store = self._vectors.require_provider()
        request: VectorQueryParams = {
            "collection": params["collection"],
            "topK": params.get("topK", 5),
            "embedding": await provider.embed_query(params["query"]),
        }
        if "filter" in params:
            request["filter"] = params["filter"]
        hits = []
        for item in await store.query(request):
            record = item["record"]
            hit: RetrievalHit = {
                "id": record["id"],
                "text": record.get("content", ""),
                "score": item["score"],
            }
            if "metadata" in record:
                hit["metadata"] = record["metadata"]
            hits.append(hit)
        return hits

    async def answer_question(self, params: AnswerQuestionParams) -> GroundedAnswer:
        retrieve: RetrieveParams = {
            "collection": params["collection"],
            "query": params["question"],
            "topK": params.get("topK", 5),
        }
        if "filter" in params:
            retrieve["filter"] = params["filter"]
        sources = await self.retrieve(retrieve)
        if not sources:
            return {"answer": _NO_SOURCES, "sources": []}
        context = "\n\n".join(
            f"[{index}] {source['text']}"
            for index, source in enumerate(sources, start=1)
        )
        prompt = (
            params.get("promptTemplate", _GROUND_PROMPT)
            .replace("{{CONTEXT}}", context, 1)
            .replace("{{QUESTION}}", params["question"], 1)
        )
        request: ChatParams = {
            "messages": [{"role": "user", "content": prompt}],
            "temperature": params.get("temperature", 0.2),
        }
        if "model" in params:
            request["model"] = params["model"]
        fragments = []
        async for event in self._ai.require_provider().chat(request):
            if event["type"] == "text":
                fragments.append(event["content"])
            elif event["type"] == "error":
                raise RuntimeError(
                    "AI generation failed while producing a grounded answer"
                )
        context_characters = (
            len(context.encode("utf-16-le", errors="surrogatepass")) // 2
        )
        return {
            "answer": "".join(fragments),
            "sources": sources,
            "contextTokens": (context_characters + 2) // 4,
        }
