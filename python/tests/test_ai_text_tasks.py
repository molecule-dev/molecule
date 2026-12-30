"""Original TypeScript parity for model-backed text tasks and hosted requests."""

import asyncio
import copy
import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from molecule_api.ai_text_tasks import AIClassification, AISummarization
from molecule_api.bond import BondRegistry
from molecule_api.bonds.llm_text_tasks import (
    LlmClassification,
    LlmSummarization,
    clean_summary,
    count_words,
    first_sentences,
    meets_cap,
)
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.molecule_summarization import MoleculeSummarization
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.i18n import I18n
from molecule_api.server import create_app


class ScriptedChat:
    name = "fixture"

    def __init__(self, *replies):
        self.replies = iter(replies)
        self.requests = []

    async def chat(self, data):
        self.requests.append(copy.deepcopy(data))
        reply = next(self.replies)
        yield {"type": "text", "content": reply} if isinstance(reply, str) else reply
        yield {"type": "done", "usage": {"inputTokens": 9, "outputTokens": 3}}


async def test_named_provider_selection_and_isolated_scaffolding():
    first, second = BondRegistry(), BondRegistry()
    first.bond("database", SQLitePool(":memory:"))
    second.bond("database", SQLitePool(":memory:"))
    for registry in (first, second):
        registry.bond("ai-classification", LlmClassification())
        registry.bond("ai-summarization", LlmSummarization())
        create_app(registry, [])
    unselected = ScriptedChat()
    selected = ScriptedChat('Intro {"scores":{"yes":1,"no":"-1","unknown":2}}')
    first.bond("ai", unselected)
    first.bond("ai", "named", selected)
    second.bond("ai", ScriptedChat("  A separate response.  "))
    result = await AIClassification(first).classify(
        {
            "text": "Test",
            "labels": ["no", "yes", "later"],
            "provider": "named",
            "multiLabel": True,
            "instructions": "Sort carefully",
            "model": "fixture-1",
        }
    )
    assert result == {
        "labels": [
            {"label": "yes", "score": 1.0},
            {"label": "no", "score": 0.0},
            {"label": "later", "score": 0.0},
        ],
        "top": "yes",
        "usage": {"inputTokens": 9, "outputTokens": 3},
    }
    assert selected.requests[0]["model"] == "fixture-1"
    assert "Additional guidance: Sort carefully" in selected.requests[0]["system"]
    assert not unselected.requests
    assert (await AISummarization(second).summarize({"text": "Second"}))[
        "summary"
    ] == "A separate response."
    with pytest.raises(LookupError, match="not bonded"):
        await AIClassification(second).classify(
            {
                "text": "Test",
                "labels": ["yes"],
                "provider": "named",
            }
        )
    with pytest.raises(ValueError, match="candidate labels"):
        await AIClassification(first).classify({"text": "Empty", "labels": []})
    isolated = BondRegistry()
    helper = AISummarization(isolated)
    one = LlmSummarization()
    isolated.bond("ai-summarization", "one", one)
    assert helper.has_provider() and helper.get_provider() is one
    isolated.bond("ai-summarization", "two", MoleculeSummarization(api_key=""))
    assert not helper.has_provider() and sorted(helper.get_all_providers()) == [
        "one",
        "two",
    ]
    helper.set_provider("default", one)
    assert helper.get_provider() is helper.get_provider_by_name("default") is one


async def test_original_typescript_prompts_and_sentence_contract():
    root = Path(__file__).resolve().parents[2] / "packages/api/bonds"
    node = shutil.which("node")
    if node is None or not (root / "ai-summarization/llm/src/provider.ts").is_file():
        pytest.skip("Node and the original text-task providers are required")
    responses = [
        "<think>internal</think> **Summary:** It gives an overly long answer without considering the requested word limit.",
        "TL;DR: “It tests language models.” Trailing fragment",
    ]
    controls = {
        "text": "How a model can answer.",
        "maxWords": 5,
        "sentences": 1,
        "focus": "behavior",
    }
    classifier_raw = 'The answer follows: ```json\n{"scores":{"rain":1.3,"cloud":"0.45","snow":-1,"extra":1}}\n```'
    classifier_controls = {
        "text": "A wet day",
        "labels": ["snow", "rain", "cloud", "clear"],
    }
    coercion_controls = {
        "text": "More labels",
        "labels": ["true", "hex", "array", "bad", "constructor", "\u00e9"],
        "multiLabel": True,
        "instructions": "Keep ranks stable",
        "model": "fixture-model",
    }
    invalid_response = '{"scores":["private-model-output"]}'
    upstream_error = {"type": "error", "message": "private-provider-response"}
    classifier_responses = [
        classifier_raw,
        '`````` {"scores":{"true":true,"hex":"0x1","array":["0.6"],"bad":"0_1","\u00e9":"0.6", "ignored":1}}',
        invalid_response,
        upstream_error,
    ]
    local = ScriptedChat(*responses, *classifier_responses)
    bonds = BondRegistry()
    bonds.bond("ai", local)
    cases = [
        "A first sentence.” A second line! trailing",
        "<thinking>hidden</thinking> **TL;DR:** `**Review**` [details](https://example.invalid) and _notes_.",
        "The model ends on the.",
        "An incomplete sentence",
        "What? “It works!” Another note.",
    ]
    source = """
        import { registerHooks } from 'node:module'
        import { existsSync, readFileSync } from 'node:fs'
        import { fileURLToPath, pathToFileURL } from 'node:url'
        const root = pathToFileURL(process.argv[1] + '/');
        const workspaceSources = {
          '@molecule/api-ai-summarization': new URL('../core/ai-summarization/src/index.ts', root).href,
          '@molecule/api-bond': new URL('../infrastructure/bond/src/index.ts', root).href,
        };
        registerHooks({ resolve(specifier, context, next) {
          const shim = specifier === '@molecule/api-ai'
            ? 'export const requireProvider = () => globalThis.fixture; export const getProviderByName = requireProvider;'
            : specifier === '@molecule/api-i18n'
              ? 'export const t = (key, params, options) => options.defaultValue.replace(/{{([A-Za-z]+)}}/g, (_, name) => params?.[name] ?? name);'
              : null;
          if (shim) return {url: 'data:text/javascript,' + encodeURIComponent(shim), shortCircuit: true};
          if (Object.hasOwn(workspaceSources, specifier)) {
            return {url: workspaceSources[specifier], shortCircuit: true};
          }
          if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
            const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
            if (existsSync(fileURLToPath(tsUrl))) return {url: tsUrl.href, shortCircuit: true};
          }
          const resolved = next(specifier, context);
          if (resolved.url.includes('/node_modules/')) {
            throw new Error(`Unexpected node_modules resolution for ${specifier} -> ${resolved.url}`);
          }
          return resolved;
        }})
        const summarization = await import(new URL('ai-summarization/llm/src/provider.ts', root));
        const classification = await import(new URL('ai-classification/llm/src/provider.ts', root));
        const { replies, controls, classifiers, cases } = JSON.parse(readFileSync(0, 'utf8'));
        const requests = [];
        globalThis.fixture = { name: 'fixture', async *chat(data) {
          requests.push(structuredClone(data));
          const reply = replies.shift();
          yield typeof reply === 'string' ? {type: 'text', content: reply} : reply;
          yield { type: 'done', usage: { inputTokens: 9, outputTokens: 3 } };
        }};
        const summary = await summarization.provider.summarize(controls);
        const labels = [];
        for (const input of classifiers) {
          try {
            labels.push(await classification.provider.classify(input));
          } catch (error) {
            labels.push(error.message);
          }
        }
        const helpers = cases.map(raw => {
          const cleaned = summarization.cleanSummary(raw);
          const first = summarization.firstSentences(cleaned, 2);
          return [cleaned, first, summarization.countWords(first), summarization.meetsCap(first, 8)];
        });
        console.log(JSON.stringify({ summary, labels, requests, helpers }));
    """
    result = await asyncio.to_thread(
        subprocess.run,
        [node, "--input-type=module", "-e", source, str(root)],
        input=json.dumps(
            {
                "replies": [*responses, *classifier_responses],
                "controls": controls,
                "classifiers": [
                    classifier_controls,
                    coercion_controls,
                    classifier_controls,
                    classifier_controls,
                ],
                "cases": cases,
            }
        ),
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    reference = json.loads(result.stdout)
    summary = await LlmSummarization(bonds).summarize(controls)
    assert summary["withinCap"] and summary["attempts"] == 2
    assert summary == reference["summary"]
    classifier = LlmClassification(bonds)
    assert await classifier.classify(classifier_controls) == reference["labels"][0]
    normalized = await classifier.classify(coercion_controls)
    assert normalized == reference["labels"][1]
    assert [label["score"] for label in normalized["labels"]] == [1, 1, 0.6, 0.6, 0, 0]
    with pytest.raises(TypeError, match="could not parse") as parsed:
        await classifier.classify(classifier_controls)
    with pytest.raises(RuntimeError, match="provider returned an error") as upstream:
        await classifier.classify(classifier_controls)
    assert list(map(str, (parsed.value, upstream.value))) == reference["labels"][2:]
    assert "private-" not in str(parsed.value)
    assert "private-" not in str(upstream.value)
    assert local.requests == reference["requests"]
    helpers = []
    for raw in cases:
        cleaned = clean_summary(raw)
        first = first_sentences(cleaned, 2)
        helpers.append([cleaned, first, count_words(first), meets_cap(first, 8)])
    assert helpers == reference["helpers"]


async def test_classification_localizes_validation_and_named_provider_errors():
    bonds = BondRegistry()
    i18n = I18n(bonds)
    i18n.add_translations(
        "en",
        {
            "ai-classification.error.noLabels": "Add candidate labels.",
            "ai-classification.error.aiProviderNotFound": "Unknown model {{name}}.",
        },
    )
    classifier = LlmClassification(bonds)
    with pytest.raises(ValueError, match=r"^Add candidate labels\.$"):
        await classifier.classify({"text": "Probe", "labels": []})
    with pytest.raises(LookupError, match=r"^Unknown model fixture\.$"):
        await classifier.classify(
            {"text": "Probe", "labels": ["ok"], "provider": "fixture"}
        )


@pytest.fixture
def receiver():
    requests = []

    class RequestHandler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers["Authorization"], body))
            if body["text"] == "rate limited":
                self.send_response(429)
                self.send_header("Retry-After", "15")
                payload = {
                    "errorKey": "broker.error.rateLimited",
                    "error": "fixture refused",
                }
            elif body["text"] == "bad response":
                self.send_response(200)
                payload = {"other": True}
            else:
                self.send_response(200)
                payload = {
                    "summary": "The fixture summarized.",
                    "attempts": 1,
                    "withinCap": True,
                }
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/api/v1/services", requests
        finally:
            server.shutdown()
            thread.join()


async def test_hosted_summarization_protocol_and_local_validation(receiver):
    origin, requests = receiver
    provider = MoleculeSummarization(api_key="fixture-key", services_url=origin)
    assert await provider.summarize(
        {
            "text": "Useful text",
            "focus": "Facts",
            "format": "tldr",
            "maxWords": 10,
            "model": "private-selection",
            "provider": "local",
        }
    ) == {"summary": "The fixture summarized.", "attempts": 1, "withinCap": True}
    assert requests == [
        (
            "/api/v1/services/summarization/summarize",
            "Bearer fixture-key",
            {"text": "Useful text", "maxWords": 10, "focus": "Facts", "format": "tldr"},
        ),
    ]
    for request, status in [
        ({"text": ""}, 400),
        ({"text": "x", "maxWords": 501}, 400),
        ({"text": "😀" * 50_001}, 413),
    ]:
        with pytest.raises(MoleculeServiceError) as failure:
            await provider.summarize(request)
        assert failure.value.status == status
    stop = asyncio.Event()
    stop.set()
    with pytest.raises(asyncio.CancelledError):
        await provider.summarize({"text": "Cancelled", "signal": stop})
    assert len(requests) == 1
    with pytest.raises(MoleculeServiceError) as failure:
        await provider.summarize({"text": "rate limited"})
    assert failure.value.error_key == "broker.error.rateLimited"
    assert failure.value.retry_after_seconds == 15
    with pytest.raises(MoleculeServiceError) as failure:
        await provider.summarize({"text": "bad response"})
    assert failure.value.error_key == "hostedServices.error.invalidResponse"


async def test_hosted_summarization_matches_original_on_the_same_receiver(receiver):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_HOSTED_SUMMARY_JS_DIR")
    if not node or not fixture:
        pytest.skip("The compiled TypeScript hosted summarization fixture is required")
    from uuid import uuid4

    origin, requests = receiver
    key = uuid4().hex
    provider = MoleculeSummarization(api_key=key, services_url=origin)
    controls = {
        "text": "Protocol fixture", "maxWords": 8, "maxLength": 120, "sentences": 2,
        "attempts": 2, "format": "tldr", "focus": "Names", "model": "discard", "provider": "discard",
    }
    corrections = [
        {"text": ""}, {"text": "😀" * 50_001}, {"text": "ok", "maxWords": 501},
        {"text": "ok", "sentences": 2.5}, {"text": "ok", "format": "haiku"},
        {"text": "ok", "focus": "*" * 2001}, {"text": "bad response"}, {"text": "rate limited"},
    ]
    native = await provider.summarize(controls)
    failures = []
    for request in corrections:
        with pytest.raises(MoleculeServiceError) as failure:
            await provider.summarize(request)
        error = failure.value
        failures.append({
            "message": str(error), "status": error.status,
            "errorKey": error.error_key, "retryAfterSeconds": error.retry_after_seconds,
        })
    expected = [(path, auth == f"Bearer {key}", body) for path, auth, body in requests]
    requests.clear()

    script = """
import { readFileSync } from 'node:fs';
import { createProvider } from './dist/provider.js';
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const summary = createProvider({servicesUrl:fixture.origin});
const result = await summary.summarize(fixture.controls);
const errors = [];
for (const request of fixture.corrections) {
  try { await summary.summarize(request); }
  catch (error) { errors.push({message:error.message, status:error.status,
    errorKey:error.errorKey ?? null, retryAfterSeconds:error.retryAfterSeconds ?? null}); }
}
const control = new AbortController();
control.abort();
let aborted = false;
try { await summary.summarize({text:'Cancelled', signal:control.signal}); }
catch (error) { aborted = error.name === 'AbortError'; }
process.stdout.write(JSON.stringify({result, errors, aborted}) + '\\n');
"""
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script,
        cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath), "MOLECULE_API_KEY": key},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"origin": origin, "controls": controls, "corrections": corrections}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 15)
    assert process.returncode == 0, "The original hosted summarization fixture did not complete"
    leaked = key.encode() in output + diagnostics
    assert not leaked
    assert json.loads(output.splitlines()[-1]) == {"result": native, "errors": failures, "aborted": True}
    assert [(path, auth == f"Bearer {key}", body) for path, auth, body in requests] == expected
    assert all(authenticated for _, authenticated, _ in expected)


async def test_hosted_summarization_with_configured_key():
    if not os.getenv("MOLECULE_API_KEY"):
        pytest.skip("MOLECULE_API_KEY is not configured")
    result = await MoleculeSummarization().summarize(
        {
            "text": "SQLite and PostgreSQL can both store relational data.",
            "format": "tldr",
        }
    )
    assert result["summary"].strip()
