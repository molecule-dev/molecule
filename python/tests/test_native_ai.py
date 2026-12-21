"""Verify the native Gemini and Anthropic model APIs with local receivers."""

import asyncio
import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qsl, urlencode, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.anthropic_ai import (
    AnthropicAI,
    anthropic_body,
    anthropic_tool_id,
)
from molecule_api.bonds.gemini_ai import GoogleAI, gemini_body


def test_anthropic_tool_ids_match_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ai/anthropic/src/tool-ids.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript tool id source are required")
    ids = [
        "fixture",
        "call_123-with-name",
        "old/namespace:item",
        "a!b",
        "a?b",
        "test🙂",
        "",
    ]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
import {readFileSync} from 'node:fs';
const {toAnthropicToolId} = await import(process.argv[1]);
console.log(JSON.stringify(JSON.parse(readFileSync(0, 'utf8')).map(toAnthropicToolId)));
""",
            source.as_uri(),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
        input=json.dumps(ids),
    )
    assert json.loads(result.stdout) == list(map(anthropic_tool_id, ids))


def _stream(items):
    return ": pulse\n\n" + "".join(f"data: {json.dumps(item)}\n\n" for item in items)


@pytest.fixture
def native_receiver():
    key = uuid4().hex
    calls = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, content_type, result):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("request-id", "fixture-request")
            self.end_headers()
            self.wfile.write(result.encode())

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            target = urlsplit(self.path)
            query_fields = dict(parse_qsl(target.query))
            query = urlencode({"alt": query_fields["alt"]}) if "alt" in query_fields else ""
            path = f"{target.path}?{query}" if query else target.path
            if path == "/v1/messages":
                authenticated = self.headers.get("X-Api-Key") == key
                calls.append(
                    (
                        path,
                        authenticated,
                        body,
                        self.headers.get("Anthropic-Beta"),
                        self.headers.get("Anthropic-Version"),
                    )
                )
                usage = {
                    "input_tokens": 15,
                    "cache_read_input_tokens": 5,
                    "cache_creation_input_tokens": 4,
                    "output_tokens": 0,
                }
                terminal_usage = {
                    "output_tokens": 9,
                    "speed": "fast",
                    "server_tool_use": {"web_search_requests": 2},
                }
                message = {
                    "id": "msg-fixture",
                    "model": "claude-revision",
                    "usage": usage,
                }
                events = [
                    {"type": "message_start", "message": message},
                    {
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {"type": "thinking", "thinking": ""},
                    },
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "thinking_delta", "thinking": "Reasoning"},
                    },
                    {"type": "content_block_stop", "index": 0},
                    {
                        "type": "content_block_start",
                        "index": 1,
                        "content_block": {"type": "text", "text": ""},
                    },
                    {
                        "type": "content_block_delta",
                        "index": 1,
                        "delta": {"type": "text_delta", "text": "Fixture"},
                    },
                    {"type": "content_block_stop", "index": 1},
                    {
                        "type": "content_block_start",
                        "index": 2,
                        "content_block": {
                            "type": "tool_use",
                            "id": "tool-new",
                            "name": "lookup",
                            "input": {},
                        },
                    },
                    {
                        "type": "content_block_delta",
                        "index": 2,
                        "delta": {
                            "type": "input_json_delta",
                            "partial_json": '{"item":',
                        },
                    },
                    {
                        "type": "content_block_delta",
                        "index": 2,
                        "delta": {
                            "type": "input_json_delta",
                            "partial_json": '"fixture"}',
                        },
                    },
                    {"type": "content_block_stop", "index": 2},
                    {"type": "message_delta", "usage": terminal_usage},
                    {"type": "message_stop"},
                ]
                if body["model"] == "failed":
                    events = [{"type": "error", "error": {"message": key}}]
                if body.get("stream"):
                    self.reply("text/event-stream", _stream(events))
                else:
                    self.reply(
                        "application/json",
                        json.dumps(
                            message
                            | {
                                "content": [{"type": "text", "text": "Fixture"}],
                                "usage": usage | terminal_usage,
                            }
                        ),
                    )
                return
            authenticated = self.headers.get("X-Goog-Api-Key") == key and "key" not in query_fields
            calls.append((path, authenticated, body, None, None))
            usage = {
                "promptTokenCount": 13,
                "cachedContentTokenCount": 3,
                "candidatesTokenCount": 6,
                "thoughtsTokenCount": 4,
            }
            base = {"responseId": "gemini-result", "modelVersion": "gemini-revision"}
            parts = [
                {"thought": True, "text": "Thinking"},
                {"text": "Fixture"},
                {
                    "toolCall": {
                        "toolType": "GOOGLE_SEARCH_WEB",
                        "args": {"queries": ["one", "two"]},
                    }
                },
                {
                    "functionCall": {"name": "lookup", "args": {"x": 3}},
                    "thoughtSignature": "cmVwbGF5",
                },
            ]
            if "streamGenerateContent" in path:
                first = base | {"candidates": [{"content": {"parts": parts}}]}
                finish = {
                    "candidates": [
                        {
                            "finishReason": "STOP",
                            "groundingMetadata": {"webSearchQueries": ["one", "two"]},
                        }
                    ],
                    "usageMetadata": usage,
                }
                self.reply("text/event-stream", _stream([first, finish]))
            elif "refused" in path:
                self.reply(
                    "application/json", '{"promptFeedback":{"blockReason":"SAFETY"}}'
                )
            else:
                packet = base | {
                    "candidates": [{"content": {"parts": parts}}],
                    "usageMetadata": usage,
                }
                self.reply("application/json", json.dumps(packet))

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            worker.join(timeout=1)


async def _lookup(input):
    raise AssertionError("The native chat adapter must return the tool call")


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize(
    ("factory", "name", "model", "suffix"),
    [(GoogleAI, "google", "gemini-3-test", "/v1beta"),
     (AnthropicAI, "anthropic", "claude-sonnet-4-6", "")],
)
async def test_native_model_wire_and_output_match_typescript(
    native_receiver, factory, name, model, suffix, stream
):
    fixture = os.getenv("MOLECULE_TEST_NATIVE_AI_JS_DIR")
    node = shutil.which("node")
    if not fixture or not node or not Path(fixture, name, "dist/index.js").is_file():
        pytest.skip("The compiled original native API adapter is required")
    origin, key, calls = native_receiver
    base_url = origin + suffix
    params = {
        "model": model,
        "requestId": "native-fixture-request",
        "endUserId": "native-fixture-user",
        "messages": [{"role": "user", "content": "Fixture"}],
        "system": "Fixture instructions",
        "cacheControl": {"type": "ephemeral"},
        "maxTokens": 256,
        "stream": stream,
        "tools": [{"name": "lookup", "description": "Find fixture", "parameters": {"type": "object"}}],
    }
    provider = factory(base_url=base_url, api_key=key)
    try:
        expected = [
            event async for event in provider.chat({
                **params, "tools": [{**tool, "execute": _lookup} for tool in params["tools"]],
            })
        ]
        assert expected[-1]["type"] == "done"
    finally:
        await provider.close()
    expected_calls = list(calls)
    calls.clear()

    script = r"""
        import {readFileSync} from 'node:fs';
        import {createProvider} from './dist/index.js';
        const {baseUrl, key, params} = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({apiKey: key, baseUrl});
        const tools = params.tools.map(tool => ({...tool, execute() { throw Error('Unexpected tool execution'); }}));
        const events = [];
        for await (const event of provider.chat({...params, tools})) events.push(event);
        process.stdout.write(JSON.stringify(events));
    """
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, cwd=Path(fixture, name), env={},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"baseUrl": base_url, "key": key, "params": params}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 15)
    assert process.returncode == 0, "The original native model fixture did not complete"
    assert key.encode() not in output + diagnostics
    assert calls == expected_calls

    def delivered(events):
        return [
            {key: value for key, value in event.items() if key != "provider" or stream}
            for event in events if event["type"] not in {"keep_alive", "usage"}
        ]

    assert delivered(json.loads(output)) == delivered(expected)


async def test_gemini_native_stream_uses_signature_and_counts_search(native_receiver):
    origin, key, calls = native_receiver
    provider = GoogleAI(base_url=origin + "/v1beta", api_key=key, model="gemini-3-test")
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [
                        {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": "old-call",
                                    "name": "lookup",
                                    "input": {"x": 1},
                                    "signature": "b2xk",
                                }
                            ],
                        },
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "tool_result",
                                    "tool_use_id": "old-call",
                                    "content": 2,
                                },
                                {
                                    "type": "document",
                                    "mediaType": "application/pdf",
                                    "data": "fixture",
                                },
                            ],
                        },
                    ],
                    "tools": [
                        {
                            "name": "lookup",
                            "description": "Read fixture",
                            "parameters": {"type": "object"},
                            "execute": _lookup,
                        }
                    ],
                    "serverTools": [{"type": "google_search", "name": "search"}],
                    "toolChoice": {"type": "tool", "name": "lookup"},
                    "system": "Instructions",
                    "thinking": {
                        "type": "enabled",
                        "budgetTokens": 10,
                        "effort": "medium",
                    },
                    "maxTokens": 100,
                    "extraBody": {
                        "generationConfig": {"maxOutputTokens": 1, "topP": 0.7}
                    },
                }
            )
        ]
        url, auth, body, _, _ = calls[0]
        assert (
            url == "/v1beta/models/gemini-3-test:streamGenerateContent?alt=sse" and auth
        )
        assert body["contents"][0]["parts"][0]["thoughtSignature"] == "b2xk"
        assert body["contents"][1]["parts"] == [
            {"functionResponse": {"name": "lookup", "response": {"result": 2}}},
            {"inlineData": {"mimeType": "application/pdf", "data": "fixture"}},
        ]
        assert body["generationConfig"] == {
            "maxOutputTokens": 100,
            "topP": 0.7,
            "thinkingConfig": {"includeThoughts": True, "thinkingLevel": "medium"},
        }
        assert body["toolConfig"] == {
            "functionCallingConfig": {
                "mode": "ANY",
                "allowedFunctionNames": ["lookup"],
            },
            "includeServerSideToolInvocations": True,
        }
        assert events[0]["type"] == "keep_alive"
        assert {
            "type": "tool_use",
            "id": "call_1",
            "name": "lookup",
            "input": {"x": 3},
            "signature": "cmVwbGF5",
        } in events
        assert events[-1]["type"] == "done" and events[-1]["usage"] == {
            "inputTokens": 10,
            "outputTokens": 10,
            "cacheReadInputTokens": 3,
            "reasoningOutputTokens": 4,
            "meteredOutputTokens": 6,
            "webSearchRequests": 2,
        }
        prior = [event for event in events if event["type"] == "tool_use"]
        plain = [
            event
            async for event in provider.chat(
                {
                    "model": "gemini-2.0",
                    "stream": False,
                    "messages": [{"role": "assistant", "content": prior}],
                    "thinking": {"type": "enabled", "budgetTokens": 100},
                }
            )
        ]
        assert calls[-1][0] == "/v1beta/models/gemini-2.0:generateContent"
        assert "generationConfig" not in calls[-1][2]
        assert calls[-1][2]["contents"][0]["parts"][0]["thoughtSignature"] == "cmVwbGF5"
        assert plain[-1]["type"] == "done"
    finally:
        await provider.close()


def test_gemini_default_model_and_thinking_allow_list(monkeypatch):
    # gemini-helium carries no version number, so the version-based allow-list
    # does not reach it on its own: without its explicit alternative the effort
    # level was silently never sent (2026-12-18). A pre-thinking id must still
    # send none — the provider refuses the block there.
    monkeypatch.delenv("GOOGLE_AI_MODEL", raising=False)
    provider = GoogleAI(base_url="https://google.invalid/v1beta", api_key="gk")
    params = {
        "messages": [{"role": "user", "content": "hi"}],
        "thinking": {"type": "enabled", "budgetTokens": 8000, "effort": "minimal"},
    }
    assert provider._model == "gemini-helium"
    assert gemini_body(params, "gemini-helium")["generationConfig"] == {
        "thinkingConfig": {"includeThoughts": True, "thinkingLevel": "minimal"}
    }
    assert "generationConfig" not in gemini_body(params, "gemini-2.0-flash")


def test_anthropic_default_model(monkeypatch):
    # No model is passed, so this is the port's default: the current Opus, the
    # same id the TypeScript bond defaults to. The workspace gate
    # (verify-model-defaults.mjs) refuses a default the catalog has superseded,
    # so the two literals move together (opus-5-5 → opus-5-6 on 2026-12-21).
    # The current Opus takes adaptive thinking and effort only — never a budget.
    monkeypatch.delenv("ANTHROPIC_BASE_URL", raising=False)
    provider = AnthropicAI(base_url="https://anthropic.invalid", api_key="ak")
    params = {
        "messages": [{"role": "user", "content": "hi"}],
        "thinking": {"type": "enabled", "budgetTokens": 16000, "effort": "medium"},
    }
    assert provider._model == "claude-opus-5-6"
    body = anthropic_body(params, "claude-opus-5-6", 64, stream=False)
    assert body["model"] == "claude-opus-5-6"
    assert body["thinking"] == {"type": "adaptive"}
    assert body["output_config"] == {"effort": "medium"}
    # A model the caller names is sent in place of the default.
    named = anthropic_body(params, "claude-python-fixture", 64, stream=False)
    assert named["model"] == "claude-python-fixture"


async def test_anthropic_native_stream_cache_flags_and_tool_ids(native_receiver):
    origin, key, calls = native_receiver
    provider = AnthropicAI(base_url=origin, api_key=key)
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [
                        {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": "old:tool/1",
                                    "name": "lookup",
                                    "input": {},
                                }
                            ],
                        },
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "tool_result",
                                    "tool_use_id": "old:tool/1",
                                    "content": "done",
                                }
                            ],
                        },
                    ],
                    "system": "Instructions",
                    "cacheControl": {"type": "ephemeral"},
                    "speed": "fast",
                    "temperature": 0.2,
                    "tools": [
                        {
                            "name": "lookup",
                            "description": "Read fixture",
                            "parameters": {"type": "object"},
                            "execute": _lookup,
                        }
                    ],
                    "thinking": {
                        "type": "enabled",
                        "budgetTokens": 100,
                        "effort": "high",
                    },
                    "endUserId": "fixture-user",
                }
            )
        ]
        path, auth, body, beta, version = calls[0]
        assert (path, auth, beta, version) == (
            "/v1/messages",
            True,
            "fast-mode-2026-02-01",
            "2023-06-01",
        )
        assert body["thinking"] == {"type": "adaptive"} and body["output_config"] == {
            "effort": "high"
        }
        assert "temperature" not in body and body["metadata"] == {
            "user_id": "fixture-user"
        }
        assert (
            body["system"][0]["cache_control"]
            == body["tools"][-1]["cache_control"]
            == {"type": "ephemeral"}
        )
        encoded = anthropic_tool_id("old:tool/1")
        assert (
            body["messages"][0]["content"][0]["id"]
            == body["messages"][1]["content"][0]["tool_use_id"]
            == encoded
        )
        assert events[1]["usage"]["inputTokens"] == 15
        assert {"type": "thinking", "content": "Reasoning"} in events
        assert {
            "type": "tool_use",
            "id": "tool-new",
            "name": "lookup",
            "input": {"item": "fixture"},
        } in events
        assert events[-1]["usage"] == {
            "inputTokens": 15,
            "outputTokens": 9,
            "cacheReadInputTokens": 5,
            "cacheCreationInputTokens": 4,
            "speed": "fast",
            "webSearchRequests": 2,
        }
        assert events[-1]["provider"]["traceId"] == "fixture-request"
        plain = [
            event
            async for event in provider.chat(
                {
                    "messages": [],
                    "stream": False,
                    "thinking": {"type": "enabled", "budgetTokens": 64},
                }
            )
        ]
        assert calls[-1][3] == "interleaved-thinking-2025-05-14"
        assert calls[-1][2]["thinking"] == {"type": "enabled", "budget_tokens": 64}
        assert plain[0]["content"] == "Fixture"
        error = [
            event async for event in provider.chat({"messages": [], "model": "failed"})
        ]
        assert error[-1]["type"] == "error" and key not in error[-1]["message"]
    finally:
        await provider.close()


@pytest.mark.parametrize(
    ("key", "factory"),
    [("GOOGLE_AI_API_KEY", GoogleAI), ("ANTHROPIC_API_KEY", AnthropicAI)],
)
async def test_live_native_model(key, factory):
    if not os.getenv(key):
        pytest.skip(f"{key} is required for live model verification")
    provider = factory(timeout_ms=20_000)
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [{"role": "user", "content": "Say hello."}],
                    "maxTokens": 64,
                }
            )
        ]
        if not any(event["type"] == "text" for event in events):
            pytest.fail(f"The {provider.name} endpoint returned no text")
    finally:
        await provider.close()
