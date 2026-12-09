"""Verify provider selection and OpenAI, Gemini, and hosted embedding APIs."""

import asyncio
import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.ai_embeddings import AIEmbeddings, MultimodalEmbeddingsProvider
from molecule_api.bond import BondRegistry
from molecule_api.bonds.gemini_embeddings import (
    GeminiEmbeddings,
    GeminiEmbeddingsError,
    apply_task_prefix,
    is_embedding_task,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.molecule_embeddings import (
    MoleculeEmbeddings,
    batch_embedding_inputs,
)
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.openai_embeddings import OpenAIEmbeddings
from molecule_api.http import ApiError


@pytest.fixture
def embedding_receiver():
    key = uuid4().hex
    requests = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            data = json.loads(
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
            )
            gemini = self.path.endswith(":batchEmbedContents")
            auth = (
                self.headers.get("X-Goog-Api-Key") == key
                if gemini
                else self.headers.get("Authorization") == f"Bearer {key}"
            )
            requests.append((self.path, auth, data))
            status, payload = 200, {}
            redirect = False
            if gemini:
                batches = data["requests"]
                if "invalid" in self.path:
                    status, payload = (
                        403,
                        {"error": {"message": key, "status": "PERMISSION_DENIED"}},
                    )
                elif "bad-count" in self.path:
                    payload = {"embeddings": []}
                else:
                    payload = {
                        "embeddings": [
                            {"values": [len(item["content"]["parts"]), i + 1]}
                            for i, item in enumerate(batches)
                        ],
                        "usageMetadata": {"promptTokenCount": len(batches) * 6},
                    }
            elif self.path == "/v1/embeddings":
                values = data["input"]
                if (
                    values == ["retry"]
                    and sum(record[2].get("input") == values for record in requests)
                    == 1
                ):
                    status, payload = 503, {"error": {"message": key}}
                elif values == ["duplicate-index", "fixture"]:
                    payload = {
                        "data": [
                            {"index": 0, "embedding": [1]},
                            {"index": 0, "embedding": [2]},
                        ]
                    }
                elif values == ["rejected"]:
                    status, payload = 401, {"error": {"message": key}}
                else:
                    payload = {
                        "data": [
                            {"index": i, "embedding": [len(text), 1]}
                            for i, text in reversed(list(enumerate(values)))
                        ],
                        "model": "model-served",
                        "usage": {
                            "prompt_tokens": len(values),
                            "total_tokens": len(values) + 1,
                        },
                    }
            elif self.path == "/api/v1/services/embeddings/embed":
                values = data["input"]
                if values == ["quota"]:
                    status, payload = (
                        429,
                        {"error": key, "errorKey": "broker.error.rateLimited"},
                    )
                elif values == ["refused"]:
                    status, payload = 503, {"error": key, "errorKey": key}
                elif values == ["gateway"]:
                    status, payload = 502, b"<html>not a service response</html>"
                elif values == ["malformed vector"]:
                    payload = {"embeddings": [[key]]}
                elif values == ["redirect"]:
                    status, redirect = 307, True
                else:
                    payload = {
                        "embeddings": [[len(text), 0] for text in values],
                        "model": "molecule-model",
                        "usage": {"promptTokens": 2, "totalTokens": 3},
                    }
            else:
                status = 404

            result = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(result)))
            self.send_header("Retry-After", "0")
            if redirect:
                self.send_header("Location", "/unexpected-redirect")
            self.end_headers()
            self.wfile.write(result)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, requests
        finally:
            server.shutdown()
            thread.join(timeout=5)


def test_embedding_provider_is_app_scoped():
    first, another = AIEmbeddings(BondRegistry()), AIEmbeddings(BondRegistry())
    assert first.get_provider() is None
    with pytest.raises(LookupError, match="No provider bonded"):
        first.require_provider()
    text, multimodal = OpenAIEmbeddings(api_key=""), GeminiEmbeddings(api_key="")
    first.set_provider(text)
    assert first.has_provider() and first.require_provider() is text
    assert not isinstance(text, MultimodalEmbeddingsProvider)
    assert isinstance(multimodal, MultimodalEmbeddingsProvider)
    another.bonds.bond("ai-embeddings", multimodal)
    assert another.require_provider() is multimodal
    assert first.require_provider() is text


async def test_openai_ordered_batches_retry_and_response_validation(
    embedding_receiver, caplog, monkeypatch
):
    base, key, requests = embedding_receiver
    adapter = OpenAIEmbeddings(
        api_key=key, base_url=base + "/v1", max_batch_size=2, dimensions=400
    )
    assert await adapter.embed({"input": []}) == {
        "embeddings": [],
        "model": "text-embedding-3-small",
        "usage": {"promptTokens": 0, "totalTokens": 0},
    }
    assert requests == []
    result = await adapter.embed(
        {"input": ["a", "bbbb", "cccccc"], "model": "custom", "dimensions": 250}
    )
    assert result == {
        "embeddings": [[1, 1], [4, 1], [6, 1]],
        "model": "model-served",
        "usage": {"promptTokens": 3, "totalTokens": 5},
    }
    assert requests[:2] == [
        (
            "/v1/embeddings",
            True,
            {
                "model": "custom",
                "input": batch,
                "encoding_format": "float",
                "dimensions": 250,
            },
        )
        for batch in (["a", "bbbb"], ["cccccc"])
    ]
    assert await adapter.embed_query("retry") == [5, 1]
    assert len(requests) == 4 and requests[-1][2]["dimensions"] == 400
    assert await adapter.embed_documents(["portable"]) == [[8, 1]]
    with pytest.raises(VendorError, match="invalid embedding index"):
        await adapter.embed_documents(["duplicate-index", "fixture"])
    assert key not in caplog.text
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    with pytest.raises(VendorError, match="Set OPENAI_API_KEY"):
        await OpenAIEmbeddings(api_key="").embed_query("example")


async def test_openai_embeddings_match_typescript_on_the_same_http_receiver(embedding_receiver):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_OPENAI_EMBEDDINGS_JS_DIR")
    if not node or not fixture:
        pytest.skip("The original TypeScript OpenAI embeddings fixture is required")
    base, key, requests = embedding_receiver
    provider = OpenAIEmbeddings(
        api_key=key, base_url=base + "/v1/", max_batch_size=2, dimensions=400,
    )
    batch = {"input": ["a", "abcd", "abcdef"], "model": "custom", "dimensions": 250}
    results = [await provider.embed({"input": []}), await provider.embed(batch)]
    results.append(await provider.embed_query("retry"))
    results.append(await provider.embed_documents(["private query"]))
    errors = []
    for inputs in (["duplicate-index", "fixture"], ["rejected"]):
        with pytest.raises(VendorError) as error:
            await provider.embed_documents(inputs)
        errors.append({"message": str(error.value), "status": error.value.status})
    expected_requests = list(requests)
    requests.clear()

    script = """
import { readFileSync } from 'node:fs';
import { createProvider } from './dist/provider.js';
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const provider = createProvider({baseUrl:fixture.base+'/v1/', maxBatchSize:2, dimensions:400});
const results = [await provider.embed({input:[]}), await provider.embed(fixture.batch)];
results.push(await provider.embedQuery('retry'));
results.push(await provider.embedDocuments(['private query']));
const errors = [];
for (const inputs of [['duplicate-index','fixture'], ['rejected']]) {
  try { await provider.embedDocuments(inputs); }
  catch (error) { errors.push({message:error.message,status:error.status ?? null}); }
}
process.stdout.write(JSON.stringify({results, errors}) + '\\n');
"""
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script,
        cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath), "OPENAI_API_KEY": key},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"base": base, "batch": batch}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 15)
    assert process.returncode == 0, "The original OpenAI embeddings fixture did not complete"
    leaked = key.encode() in output + diagnostics or any(key in error["message"] for error in errors)
    assert not leaked
    assert json.loads(output.splitlines()[-1]) == {"results": results, "errors": errors}
    assert requests == expected_requests


async def test_molecule_hosted_limits_wire_and_quota(embedding_receiver, caplog):
    base, key, requests = embedding_receiver
    adapter = MoleculeEmbeddings(
        api_key=key, services_url=f"{base}/api/v1/services", dimensions=128
    )
    result = await adapter.embed({"input": ["a"] * 257})
    assert result["model"] == "molecule-model"
    assert result["embeddings"] == [[1, 0]] * 257
    assert result["usage"] == {"promptTokens": 4, "totalTokens": 6}
    assert [
        (path, auth, len(body["input"]), body["dimensions"])
        for path, auth, body in requests
    ] == [
        ("/api/v1/services/embeddings/embed", True, 256, 128),
        ("/api/v1/services/embeddings/embed", True, 1, 128),
    ]
    assert [len(batch) for batch in batch_embedding_inputs(["a" * 32000] * 13)] == [
        12,
        1,
    ]
    assert [len(batch) for batch in batch_embedding_inputs(["🙂" * 16000] * 13)] == [
        12,
        1,
    ]
    with pytest.raises(MoleculeServiceError) as too_large:
        await adapter.embed_query("🙂" * 16001)
    assert (too_large.value.status, too_large.value.error_key) == (
        413,
        "hostedServices.error.inputTooLarge",
    )
    assert len(requests) == 2
    with pytest.raises(MoleculeServiceError) as quota:
        await adapter.embed_query("quota")
    assert (
        quota.value.status,
        quota.value.error_key,
        quota.value.retry_after_seconds,
    ) == (429, "broker.error.rateLimited", 0)
    assert key not in str(quota.value) + caplog.text
    with pytest.raises(MoleculeServiceError, match="Set MOLECULE_API_KEY"):
        await MoleculeEmbeddings(api_key="", services_url=base).embed({"input": []})


async def test_molecule_embeddings_match_typescript_on_the_same_http_receiver(
    embedding_receiver,
):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-embeddings/molecule/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("The original hosted embeddings provider is required")
    base, key, requests = embedding_receiver
    url = f"{base}/api/v1/services/"
    provider = MoleculeEmbeddings(services_url=url, api_key=key, dimensions=400)
    controls = {"input": ["🙂" * 16000] * 13, "model": "custom", "dimensions": 250}
    probes = ["🙂" * 16001, "quota", "refused", "gateway", "malformed vector", "redirect"]
    results = [
        await provider.embed({"input": []}),
        await provider.embed(controls),
        await provider.embed_query("private query"),
        await provider.embed_documents(["a", "longer"]),
    ]
    errors = []
    for text in probes:
        with pytest.raises(MoleculeServiceError) as error:
            await provider.embed_query(text)
        errors.append(
            [str(error.value), error.value.status, error.value.error_key, error.value.retry_after_seconds]
        )
    expected_requests = list(requests)
    requests.clear()

    script = """
        import { readFileSync } from 'node:fs';
        const {createProvider} = await import(process.argv[1]);
        const {url, controls, probes} = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({servicesUrl:url, dimensions:400});
        const results = [
          await provider.embed({input:[]}), await provider.embed(controls),
          await provider.embedQuery('private query'), await provider.embedDocuments(['a', 'longer']),
        ];
        const errors = [];
        for (const text of probes) {
          try { await provider.embedQuery(text); }
          catch (error) {
            errors.push([error.message, error.status, error.errorKey ?? null, error.retryAfterSeconds ?? null]);
          }
        }
        process.stdout.write(JSON.stringify({results, errors}) + '\\n');
    """
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, source.as_uri(),
        env={"PATH": os.environ.get("PATH", os.defpath), "MOLECULE_API_KEY": key},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    inputs = json.dumps({"url": url, "controls": controls, "probes": probes}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(inputs), 15)
    assert process.returncode == 0, "The hosted TypeScript embeddings fixture failed"
    leaked = key.encode() in output + diagnostics or any(key in error[0] for error in errors)
    assert not leaked
    assert json.loads(output.splitlines()[-1]) == {"results": results, "errors": errors}
    assert requests == expected_requests
    assert all(auth and path.endswith("/embeddings/embed") for path, auth, _ in requests)


async def test_gemini_tasks_multimodal_wire_and_configuration(
    embedding_receiver, monkeypatch, caplog
):
    base, key, requests = embedding_receiver
    monkeypatch.setenv("GOOGLE_AI_BASE_URL", base + "/v1beta")
    monkeypatch.delenv("GOOGLE_AI_API_KEY", raising=False)
    adapter = GeminiEmbeddings(max_batch_size=1, dimensions=256)
    assert await adapter.embed_documents([]) == []
    monkeypatch.setenv("GEMINI_API_KEY", key)
    assert await adapter.embed_query("where") == [1, 1]
    result = await adapter.embed_content(
        {
            "task": "classification",
            "inputs": [
                {
                    "text": " Photo <|image|> <|audio|>",
                    "image": {"data": b"\x00\xff", "mimeType": "image/png"},
                    "audio": {
                        "data": "https://files.example/audio",
                        "mimeType": "audio/wav",
                    },
                },
                {"video": {"data": b"video", "mimeType": "video/mp4"}},
            ],
        }
    )
    assert result == {
        "embeddings": [[3, 1], [1, 1]],
        "model": "gemini-embedding-2",
        "usage": {"promptTokens": 12, "totalTokens": 12},
    }
    assert all(
        path == "/v1beta/models/gemini-embedding-2:batchEmbedContents" and auth
        for path, auth, _ in requests
    )
    assert requests[0][2]["requests"][0] == {
        "model": "models/gemini-embedding-2",
        "content": {"parts": [{"text": "task: search result | query: where"}]},
        "output_dimensionality": 256,
    }
    assert requests[1][2]["requests"][0]["content"]["parts"] == [
        {"text": "task: classification | query: Photo"},
        {"inline_data": {"mime_type": "image/png", "data": "AP8="}},
        {
            "file_data": {
                "mime_type": "audio/wav",
                "file_uri": "https://files.example/audio",
            }
        },
    ]
    assert requests[2][2]["requests"][0]["content"]["parts"] == [
        {"inline_data": {"mime_type": "video/mp4", "data": "dmlkZW8="}}
    ]
    with pytest.raises(ValueError, match="128 to 3072"):
        await adapter.embed({"input": "example", "dimensions": 127})
    with pytest.raises(ValueError, match="MIME type"):
        await adapter.embed_content({"inputs": [{"image": b"fixture"}]})
    with pytest.raises(ValueError, match="each input"):
        await adapter.embed_content({"inputs": [{"text": "<|video|> "}]})
    assert len(requests) == 3
    with pytest.raises(GeminiEmbeddingsError, match="response count") as mismatch:
        await adapter.embed({"input": "fixture", "model": "bad-count"})
    assert mismatch.value.status == 200
    with pytest.raises(GeminiEmbeddingsError, match="HTTP 403") as rejected:
        await adapter.embed({"input": "fixture", "model": "invalid/fixture"})
    assert rejected.value.code == "PERMISSION_DENIED"
    assert "%2F" in requests[-1][0] and key not in str(rejected.value) + caplog.text
    monkeypatch.delenv("GOOGLE_AI_BASE_URL")
    with pytest.raises(ApiError, match="GOOGLE_AI_API_KEY is not set") as missing:
        await GeminiEmbeddings(api_key="").embed_query("example")
    assert (missing.value.status, missing.value.key) == (503, "config.notConfigured")

    await _compare_gemini_typescript(
        base,
        key,
        requests,
        [[1, 1], result],
        [
            [str(error), error.status, error.code]
            for error in (mismatch.value, rejected.value)
        ],
    )


async def _compare_gemini_typescript(base, key, requests, results, errors):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-embeddings/gemini/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("Node and the original Gemini embeddings provider are required")
    native_requests = list(requests)
    requests.clear()
    script = """
        import { registerHooks } from 'node:module';
        import { readFileSync } from 'node:fs';
        registerHooks({ resolve(name, context, next) {
          if (name === '@molecule/api-secrets') {
            const code = 'export function registerSecrets() {} export function configNotConfiguredError() { throw Error("A fixture key is required") }';
            return {url:'data:text/javascript,' + encodeURIComponent(code), shortCircuit:true};
          }
          if (name.startsWith('./') && name.endsWith('.js')) {
            return next(name.slice(0, -2) + 'ts', context);
          }
          return next(name, context);
        }});
        const {createProvider} = await import(process.argv[1]);
        const {base} = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({baseUrl:base+'/v1beta', maxBatchSize:1, dimensions:256});
        if ((await provider.embedDocuments([])).length) throw Error('Expected no vectors');
        process.env.GEMINI_API_KEY = process.env.FIXTURE_VENDOR_KEY;
        const results = [
          await provider.embedQuery('where'),
          await provider.embedContent({
            task:'classification',
            inputs:[
              {
                text:' Photo <|image|> <|audio|>',
                image:{data:new Uint8Array([0,255]), mimeType:'image/png'},
                audio:{data:'https://files.example/audio', mimeType:'audio/wav'},
              },
              {video:{data:Buffer.from('video'), mimeType:'video/mp4'}},
            ],
          }),
        ];
        const errors = [];
        for (const model of ['bad-count', 'invalid/fixture']) {
          try { await provider.embed({input:'fixture', model}); }
          catch (error) {
            errors.push([error.message, error.status, error.code ?? null]);
          }
        }
        process.stdout.write(JSON.stringify({results, errors}) + '\\n');
    """
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "--eval",
        script,
        source.as_uri(),
        env={"PATH": os.environ.get("PATH", os.defpath), "FIXTURE_VENDOR_KEY": key},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    inputs = json.dumps({"base": base}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(inputs), 15)
    assert process.returncode == 0, "The original Gemini embeddings fixture failed"
    assert key.encode() not in output + diagnostics
    assert json.loads(output.splitlines()[-1]) == {"results": results, "errors": errors}
    assert requests == native_requests


def test_gemini_prefixes_match_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai-embeddings/gemini/src/prefixes.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original Gemini prefixes are required")
    tasks = [
        "search",
        "question-answering",
        "fact-checking",
        "code-retrieval",
        "classification",
        "clustering",
        "similarity",
    ]
    cases = [
        (text, task, side)
        for text in ("hi", "task: existing", "title: existing", "")
        for task in tasks
        for side in ("query", "document")
    ]
    script = """
      const { applyTaskPrefix, isEmbeddingTask } = await import(process.argv[1]);
      const cases = JSON.parse(process.argv[2]);
      console.log(JSON.stringify(cases.map((args) => [applyTaskPrefix(...args), isEmbeddingTask(args[1])])));
    """
    result = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri(), json.dumps(cases)],
        text=True,
        capture_output=True,
        timeout=10,
        check=True,
    )
    assert json.loads(result.stdout) == [
        [apply_task_prefix(*case), is_embedding_task(case[1])] for case in cases
    ]
    assert not is_embedding_task("other")


@pytest.mark.parametrize(
    ("keys", "factory"),
    [
        (("OPENAI_API_KEY",), OpenAIEmbeddings),
        (("GOOGLE_AI_API_KEY", "GEMINI_API_KEY"), GeminiEmbeddings),
        (("MOLECULE_API_KEY",), MoleculeEmbeddings),
    ],
)
async def test_live_embeddings_vendors(keys, factory):
    if not any(os.getenv(key) for key in keys):
        pytest.skip(f"{' or '.join(keys)} is unavailable")
    vectors = await factory().embed_documents(
        ["Molecule backend parity fixture", "Embeddings verification"]
    )
    assert len(vectors) == 2 and len(vectors[0]) == len(vectors[1]) > 0
