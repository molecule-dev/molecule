"""Ground answers in documents retrieved through the app's semantic search."""

from molecule_api.ai import AI, ChatParams, TokenUsage
from molecule_api.ai_rag import (
    IngestInput,
    IngestResult,
    RagQueryInput,
    RagQueryResult,
    RemoveInput,
)
from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n
from molecule_api.semantic_search import SearchParams, SemanticSearch

_GROUNDING = "Answer the question using ONLY the provided context. Cite sources as [n]. If the context is insufficient, say so."
_EMPTY = "The context is empty — no relevant documents were retrieved. Tell the user you do not have information on that rather than guessing."


class RagGenerationError(RuntimeError):
    def __init__(self, error_key: str | None) -> None:
        super().__init__("AI generation failed while producing a grounded answer")
        self.error_key = error_key


class LlmRag:
    name = "llm"

    def __init__(self, bonds: BondRegistry | None = None) -> None:
        self._bonds = bonds

    def set_default_rag_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _registry(self) -> BondRegistry:
        if self._bonds is None:
            raise LookupError("A bond registry is required for the LLM RAG provider")
        return self._bonds

    async def ingest(self, params: IngestInput) -> IngestResult:
        return await SemanticSearch(self._registry()).index_documents(params)

    async def query(self, params: RagQueryInput) -> RagQueryResult:
        bonds = self._registry()
        limit = params.get("topK")
        retrieval: SearchParams = {
            "collection": params["collection"],
            "query": params["query"],
            "topK": 5 if limit is None else limit,
        }
        if "filter" in params:
            retrieval["filter"] = params["filter"]
        if "minScore" in params:
            retrieval["minScore"] = params["minScore"]
        hits = await SemanticSearch(bonds).search(retrieval)
        chat_models = AI(bonds)
        if name := params.get("provider"):
            model = chat_models.get_provider_by_name(name)
            if model is None:
                raise LookupError(
                    I18n(bonds).translate(
                        "ai-rag.error.aiProviderNotBonded",
                        {"name": name},
                        default='AI provider "{{name}}" is not bonded. Bond it before querying.',
                    )
                )
        else:
            model = chat_models.require_provider()

        system = [_GROUNDING]
        context = "\n\n".join(
            f"[{i}] {hit.get('content') or ''}" for i, hit in enumerate(hits, start=1)
        )
        if not hits:
            context = "(no relevant documents were found)"
            system.append(_EMPTY)
        if extra := params.get("system"):
            system.append(extra)
        chat: ChatParams = {
            "messages": [
                {
                    "role": "user",
                    "content": f"Context:\n{context}\n\nQuestion: {params['query']}",
                }
            ],
            "system": "\n\n".join(system),
            "stream": False,
        }
        if "model" in params:
            chat["model"] = params["model"]
        if "signal" in params:
            chat["signal"] = params["signal"]
        fragments = []
        usage: TokenUsage | None = None
        async for event in model.chat(chat):
            if event["type"] == "text":
                fragments.append(event["content"])
            elif event["type"] in ("usage", "done"):
                usage = event.get("usage")
            elif event["type"] == "error":
                raise RagGenerationError(event.get("errorKey"))
        answer: RagQueryResult = {"answer": "".join(fragments), "sources": hits}
        if usage is not None:
            answer["usage"] = usage
        return answer

    async def remove(self, params: RemoveInput) -> None:
        await SemanticSearch(self._registry()).remove_documents(params)
