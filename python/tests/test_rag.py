"""Exercise semantic retrieval and both public grounded Q&A surfaces."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from molecule_api.ai import AI
from molecule_api.ai_embeddings import AIEmbeddings
from molecule_api.ai_rag import AIRag
from molecule_api.ai_vector_store import AIVectorStore
from molecule_api.bond import BondRegistry
from molecule_api.bonds.embedding_wire import TextEmbeddings, empty_result, texts_for
from molecule_api.bonds.llm_rag import LlmRag, RagGenerationError
from molecule_api.bonds.memory_vector_store import MemoryVectorStore
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.rag_qa import RagQA, chunk_text
from molecule_api.semantic_search import SemanticSearch
from molecule_api.server import create_app


class EmbeddingsFixture(TextEmbeddings):
    name = "fixture"

    def __init__(self):
        self.calls = []

    async def embed(self, params):
        self.calls.append(params)
        result = empty_result(params.get("model", "fixture"))
        for text in texts_for(params["input"]):
            words = text.casefold()
            if "short vectors" in words:
                continue
            result["embeddings"].append([0, 1] if "dinosaur" in words else [1, 0])
        return result


class ChatFixture:
    def __init__(self, name="fixture"):
        self.name = name
        self.requests = []

    async def chat(self, request):
        self.requests.append(request)
        if "generation error" in request["messages"][0]["content"]:
            yield {
                "type": "error", "message": "private vendor detail", "errorKey": "modelUnavailable"
            }
            return
        yield {"type": "keep_alive"}
        yield {"type": "text", "content": "Read "}
        yield {"type": "usage", "usage": {"inputTokens": 5, "outputTokens": 1}}
        yield {"type": "text", "content": "source [1]."}
        yield {"type": "done", "usage": {"inputTokens": 6, "outputTokens": 3}}


def test_rag_registry_named_default_and_scope():
    main, second = BondRegistry(), BondRegistry()
    rag = AIRag(main)
    first, alternate = LlmRag(main), LlmRag(main)
    rag.set_provider("initial", first)
    rag.set_provider("secondary", alternate)
    assert rag.require_provider() is first
    assert rag.has_provider() and rag.has_provider("secondary")
    assert rag.get_provider_by_name("secondary") is alternate
    assert rag.get_all_providers() == {"initial": first, "secondary": alternate}
    assert AIRag(second).get_provider() is None
    second.bond("ai-rag", "only", first)
    assert AIRag(second).require_provider() is first
    second.bond("ai-rag", "other", alternate)
    assert AIRag(second).get_provider() is None
    with pytest.raises(LookupError, match="not configured"):
        AIRag(second).require_provider()
    rag.set_provider(alternate)
    assert rag.require_provider() is alternate


@pytest.fixture
def retrieval_app():
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    embeddings, vectors = EmbeddingsFixture(), MemoryVectorStore()
    AIEmbeddings(bonds).set_provider(embeddings)
    AIVectorStore(bonds).set_provider(vectors)
    default, specific = ChatFixture(), ChatFixture("specific")
    AI(bonds).set_provider(default)
    AI(bonds).set_provider("specific", specific)
    AIRag(bonds).set_provider(LlmRag())
    return create_app(bonds), embeddings, vectors, default, specific


async def test_semantic_search_ensures_collection_and_composes_swappable_bonds(
    retrieval_app,
):
    app, embeddings, vectors, _, _ = retrieval_app
    semantic = SemanticSearch(app.state.bonds)
    assert await SemanticSearch(BondRegistry()).index_documents(
        {"collection": "empty", "documents": []}
    ) == {"indexed": 0, "dimension": 0}
    async with app.router.lifespan_context(app):
        with pytest.raises(ValueError, match="corpus size"):
            await semantic.index_documents(
                {
                    "collection": "bad",
                    "documents": [{"id": "missing", "text": "short vectors"}],
                }
            )
        assert await vectors.list_collections() == []
        documents = [
            {"id": "a", "text": "Reset credentials", "metadata": {"kind": "guide"}},
            {"id": "b", "text": "Dinosaur facts"},
        ]
        result = await semantic.index_documents(
            {"collection": "docs", "documents": documents, "model": "index-model"}
        )
        assert result == {"indexed": 2, "dimension": 2}
        assert embeddings.calls[-1] == {
            "input": ["Reset credentials", "Dinosaur facts"],
            "model": "index-model",
        }
        assert await vectors.list_collections() == ["docs"]
        await semantic.index_documents(
            {
                "collection": "docs",
                "documents": [
                    {"id": "a", "text": "Reset password", "metadata": {"kind": "guide"}}
                ],
            }
        )
        assert embeddings.calls[-1]["inputType"] == "document"

        ranked = await semantic.search(
            {"collection": "docs", "query": "How do I reset passwords?"}
        )
        assert embeddings.calls[-1]["inputType"] == "query"
        assert ranked == [
            {
                "id": "a",
                "score": 1,
                "metadata": {"kind": "guide"},
                "content": "Reset password",
            },
            {"id": "b", "score": 0.5, "content": "Dinosaur facts"},
        ]
        query = {
            "collection": "docs",
            "query": "how",
            "model": "query-model",
            "filter": [{"field": "kind", "operator": "eq", "value": "guide"}],
            "minScore": 0.75,
        }
        assert await semantic.search(query) == ranked[:1]
        assert embeddings.calls[-1] == {"input": "how", "model": "query-model"}
        await semantic.remove_documents({"collection": "docs", "ids": ["a", "missing"]})
        assert await semantic.search(query) == []


async def test_llm_rag_app_context_named_model_usage_and_filter(retrieval_app):
    app, _, vectors, default, specific = retrieval_app
    rag = AIRag(app.state.bonds).require_provider()
    async with app.router.lifespan_context(app):
        assert await rag.ingest(
            {
                "collection": "docs",
                "documents": [
                    {
                        "id": "reset",
                        "text": "Use reset settings.",
                        "metadata": {"kind": "guide"},
                    }
                ],
            }
        ) == {"indexed": 1, "dimension": 2}
        signal = asyncio.Event()
        result = await rag.query(
            {
                "collection": "docs",
                "query": "How do I reset?",
                "provider": "specific",
                "model": "chat-model",
                "system": "Be brief.",
                "signal": signal,
            }
        )
        assert result == {
            "answer": "Read source [1].",
            "sources": [
                {
                    "id": "reset",
                    "score": 1,
                    "content": "Use reset settings.",
                    "metadata": {"kind": "guide"},
                }
            ],
            "usage": {"inputTokens": 6, "outputTokens": 3},
        }
        request = specific.requests[0]
        assert (
            request["stream"] is False
            and request["model"] == "chat-model"
            and request["signal"] is signal
        )
        assert (
            request["system"].endswith("\n\nBe brief.")
            and "Cite sources as [n]." in request["system"]
        )
        assert (
            request["messages"][0]["content"]
            == "Context:\n[1] Use reset settings.\n\nQuestion: How do I reset?"
        )
        with pytest.raises(LookupError, match="not bonded"):
            await rag.query(
                {"collection": "docs", "provider": "missing", "query": "How?"}
            )
        assert len(specific.requests) == 1 and default.requests == []

        absent = await rag.query(
            {
                "collection": "docs",
                "query": "How?",
                "filter": [{"field": "kind", "operator": "eq", "value": "other"}],
            }
        )
        assert absent["sources"] == []
        assert "The context is empty" in default.requests[-1]["system"]
        assert (
            "(no relevant documents were found)"
            in default.requests[-1]["messages"][0]["content"]
        )
        with pytest.raises(RuntimeError, match="grounded answer") as error:
            await rag.query({"collection": "docs", "query": "generation error"})
        assert "private vendor detail" not in str(error.value)
        await rag.remove({"collection": "docs", "ids": ["reset"]})
        assert await vectors.fetch({"collection": "docs", "ids": ["reset"]}) == []


async def test_llm_rag_matches_original_composition_across_the_public_contract(retrieval_app):
    node = shutil.which("node")
    fixture_root = os.getenv("MOLECULE_TEST_LLM_RAG_JS_DIR")
    if not node or not fixture_root:
        pytest.skip("The original TypeScript LLM RAG fixture is required")
    app, _, _, default, specific = retrieval_app
    rag = AIRag(app.state.bonds).require_provider()
    ingestion = {
        "collection": "docs",
        "model": "embedding-fixture",
        "documents": [
            {"id": "reset", "text": "Reset settings.", "metadata": {"kind": "guide"}},
            {"id": "museum", "text": "Dinosaur exhibit.", "metadata": {"kind": "other"}},
        ],
    }
    queries = [
        {"collection": "docs", "query": "How do I reset?", "topK": 1},
        {
            "collection": "docs", "query": "How?", "provider": "specific",
            "model": "chat-fixture", "system": "Be brief.", "minScore": 0.5,
            "filter": [{"field": "kind", "operator": "eq", "value": "other"}],
        },
    ]
    removal = {"collection": "docs", "ids": ["reset", "museum"]}
    missing = {"collection": "docs", "query": "How?", "provider": "absent"}
    failing = {"collection": "docs", "query": "generation error"}
    async with app.router.lifespan_context(app):
        indexed = await rag.ingest(ingestion)
        answers = [await rag.query(query) for query in queries]
        with pytest.raises(LookupError) as missing_model:
            await rag.query(missing)
        with pytest.raises(RagGenerationError) as generation:
            await rag.query(failing)
        await rag.remove(removal)
        empty = await rag.query(queries[0])

    script = """
import { readFileSync } from 'node:fs';
import { setProvider as setChat } from '@molecule/api-ai';
import { setProvider as setEmbeddings } from '@molecule/api-ai-embeddings';
import { setProvider as setVectors } from '@molecule/api-ai-vector-store';
import { provider as vectors } from '@molecule/api-ai-vector-store-memory';
import { provider as rag } from './dist/provider.js';
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const embedding = text => text.toLowerCase().includes('dinosaur') ? [0, 1] : [1, 0];
setEmbeddings({
  name: 'fixture',
  async embed({input}) { return {embeddings: [].concat(input).map(embedding)}; },
  async embedDocuments(inputs) { return inputs.map(embedding); },
  async embedQuery(text) { return embedding(text); },
});
setVectors(vectors);
const requests = {default: [], specific: []};
function chatProvider(name) { return { name, async *chat(request) {
  requests[name].push(request);
  if (request.messages[0].content.includes('generation error')) {
    yield { type:'error', message:'private vendor detail', errorKey:'modelUnavailable' };
    return;
  }
  yield {type:'keep_alive'};
  yield {type:'text', content:'Read '};
  yield {type:'usage', usage:{inputTokens:5, outputTokens:1}};
  yield {type:'text', content:'source [1].'};
  yield {type:'done', usage:{inputTokens:6, outputTokens:3}};
} }; }
setChat(chatProvider('default'));
setChat('specific', chatProvider('specific'));
const indexed = await rag.ingest(fixture.ingestion);
const answers = [];
for (const query of fixture.queries) answers.push(await rag.query(query));
let missing, error;
try { await rag.query(fixture.missing); } catch (reason) { missing = reason.message; }
try { await rag.query(fixture.failing); }
catch (reason) { error = { message:reason.message, key:reason.errorKey }; }
await rag.remove(fixture.removal);
const empty = await rag.query(fixture.queries[0]);
process.stdout.write(JSON.stringify({indexed, answers, missing, error, requests, empty}) + '\\n');
"""
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script,
        cwd=fixture_root, env={"PATH": os.environ.get("PATH", os.defpath)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = {
        "ingestion": ingestion, "queries": queries, "missing": missing,
        "failing": failing, "removal": removal,
    }
    output, diagnostics = await asyncio.wait_for(
        process.communicate(json.dumps(payload).encode()), 15
    )
    assert process.returncode == 0, "The TypeScript RAG fixture did not complete"
    leaked = b"private vendor detail" in output + diagnostics
    assert not leaked
    assert json.loads(output.splitlines()[-1]) == {
        "indexed": indexed, "answers": answers, "missing": str(missing_model.value),
        "error": {"message": str(generation.value), "key": generation.value.error_key},
        "requests": {"default": default.requests, "specific": specific.requests},
        "empty": empty,
    }


def test_chunk_text_matches_original_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/ai/rag-qa/src/chunker.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript chunker are required")
    samples = [
        ["", {}],
        [
            "alpha. beta! gamma? delta.\n\ntwo paragraphs.",
            {"maxChars": 17, "overlap": 3},
        ],
        [
            "compress the whole document\n\n into chunks",
            {"maxChars": 14, "overlap": 4, "preferParagraphs": False},
        ],
        [
            "😀😀Unicode boundary 😀 for JS string indexing.",
            {"maxChars": 3, "overlap": 1},
        ],
        [
            "\ufeff\u00a0 padded\u00a0\\ and spaces \u2029",
            {"maxChars": 8, "overlap": 2},
        ],
    ]
    runner = """
      const { chunkText } = await import(process.argv[1]);
      const samples = JSON.parse(process.argv[2]);
      console.log(JSON.stringify(samples.map(([text, opts]) => chunkText(text, opts))));
    """
    expected = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            runner,
            source.as_uri(),
            json.dumps(samples),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    assert json.loads(expected.stdout) == [chunk_text(*sample) for sample in samples]


async def test_rag_qa_chunk_indexing_filtered_prompt_and_deletion(retrieval_app):
    app, _, vectors, model, _ = retrieval_app
    qa = RagQA(app.state.bonds)
    async with app.router.lifespan_context(app):
        await vectors.create_collection({"name": "kb", "dimension": 2})
        query = {"collection": "kb", "question": "Where is reset?"}
        assert await qa.answer_question(query) == {
            "answer": "I don't know based on the provided sources.",
            "sources": [],
        }
        assert model.requests == []
        content = "Configure password reset.\n\nDinosaur facts belong elsewhere."
        chunking = {"maxChars": 30, "overlap": 0}
        ids = await qa.index_document(
            {
                "collection": "kb",
                "documentId": "article",
                "text": content,
                "chunking": chunking,
                "metadata": {"workspace": "one", "document_id": "overridden"},
            }
        )
        assert ids == [
            f"article::{i}" for i in range(len(chunk_text(content, chunking)))
        ]
        first = await vectors.fetch({"collection": "kb", "ids": ids[:1]})
        assert first[0]["metadata"] == {
            "workspace": "one",
            "document_id": "article",
            "chunk_index": 0,
        }
        filter_rules = [
            {"field": "chunk_index", "operator": "eq", "value": 0},
            {"field": "workspace", "operator": "eq", "value": "one"},
        ]
        answer = await qa.answer_question(
            {
                **query,
                "filter": filter_rules,
                "model": "grounded-chat",
                "temperature": 0,
                "promptTemplate": "Q={{QUESTION}}; sources={{CONTEXT}}",
            }
        )
        context = "[1] Configure password reset."
        assert answer == {
            "answer": "Read source [1].",
            "contextTokens": (len(context) + 2) // 4,
            "sources": [
                {
                    "id": "article::0",
                    "text": "Configure password reset.",
                    "score": 1,
                    "metadata": {
                        "workspace": "one",
                        "document_id": "article",
                        "chunk_index": 0,
                    },
                }
            ],
        }
        assert model.requests[-1] == {
            "messages": [
                {"role": "user", "content": f"Q=Where is reset?; sources={context}"}
            ],
            "temperature": 0,
            "model": "grounded-chat",
        }
        await qa.delete_document(
            {"collection": "kb", "documentId": "article", "maxChunks": len(ids)}
        )
        assert await qa.retrieve({"collection": "kb", "query": "reset"}) == []
