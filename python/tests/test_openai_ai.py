"""Verify OpenAI Responses and compatible Chat Completions protocols."""

import asyncio
import json
import os
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.openai_ai import OpenAIChat
from molecule_api.bonds.openai_responses import responses_input

REASONING = {
    "id": "reason-1",
    "type": "reasoning",
    "encrypted_content": "opaque-provider-fixture",
}
SEARCH = {"id": "search-1", "type": "web_search_call", "status": "completed"}
CALL = {
    "id": "function-1",
    "type": "function_call",
    "call_id": "call-1",
    "name": "lookup",
    "arguments": '{"item":"fixture"}',
}
USAGE = {
    "input_tokens": 30,
    "output_tokens": 15,
    "input_tokens_details": {"cached_tokens": 7, "cache_write_tokens": 3},
    "output_tokens_details": {"reasoning_tokens": 5},
}
RESPONSE = {"id": "response-1", "model": "fixture-revision", "usage": USAGE}
NORMALIZED = {
    "inputTokens": 20,
    "outputTokens": 15,
    "reasoningOutputTokens": 5,
    "cacheReadInputTokens": 7,
    "cacheCreationInputTokens": 3,
    "webSearchRequests": 1,
}


@pytest.fixture
def openai_receiver():
    key = uuid4().hex
    received = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, kind, body):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("x-request-id", "openai-trace")
            self.end_headers()
            self.wfile.write(body.encode())

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append(
                (
                    self.path,
                    self.headers.get("Authorization") == f"Bearer {key}",
                    self.headers.get("X-Mol-Request-Id"),
                    request,
                )
            )
            if request["model"] == "quota":
                self.reply(
                    429,
                    "application/json",
                    json.dumps(
                        {"error": {"code": "insufficient_quota", "message": key}}
                    ),
                )
                return
            if self.path == "/v1/chat/completions":
                payload = {
                    "choices": [{"message": {"content": "Compatible"}}],
                    "usage": {
                        "prompt_tokens": 12,
                        "completion_tokens": 7,
                        "prompt_tokens_details": {"cached_tokens": 4},
                    },
                }
                self.reply(200, "application/json", json.dumps(payload))
                return
            if not request.get("stream"):
                payload = RESPONSE | {
                    "output": [
                        REASONING,
                        SEARCH,
                        {
                            "type": "message",
                            "content": [{"type": "output_text", "text": "Output"}],
                        },
                        CALL,
                    ]
                }
                self.reply(200, "application/json", json.dumps(payload))
                return
            events = [{"type": "response.created", "response": RESPONSE}]
            if request["model"] == "truncated":
                events.append(
                    {"type": "response.output_text.delta", "delta": "Partial"}
                )
            else:
                events.extend(
                    [
                        {"type": "response.output_text.delta", "delta": "Output"},
                        {"type": "response.output_item.done", "item": REASONING},
                        {"type": "response.output_item.added", "item": SEARCH},
                        {"type": "response.output_item.done", "item": SEARCH},
                        {"type": "response.output_item.added", "item": CALL},
                        {
                            "type": "response.function_call_arguments.delta",
                            "item_id": "function-1",
                            "delta": CALL["arguments"],
                        },
                        {"type": "response.output_item.done", "item": CALL},
                        {
                            "type": "response.completed",
                            "response": RESPONSE | {"output": [SEARCH]},
                        },
                    ]
                )
            body = (
                ": heartbeat\n\n"
                + "".join(f"data: {json.dumps(event)}\n\n" for event in events)
                + "data: [DONE]\n\n"
            )
            self.reply(200, "text/event-stream", body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, received
        finally:
            server.shutdown()
            worker.join(timeout=1)


async def test_responses_wire_and_provider_bound_replay(openai_receiver):
    origin, key, calls = openai_receiver
    chat = OpenAIChat(
        base_url=origin + "/v1", api_key=key, api="responses", default_model="fixture"
    )

    async def lookup(input):
        raise AssertionError("Tool execution is the caller's responsibility")

    try:
        events = [
            event
            async for event in chat.chat(
                {
                    "messages": [{"role": "user", "content": "Fixture"}],
                    "requestId": "fixture-id",
                    "endUserId": "fixture-user",
                    "stream": False,
                    "system": "Instructions",
                    "maxTokens": 90,
                    "thinking": {
                        "type": "enabled",
                        "budgetTokens": 10,
                        "effort": "low",
                    },
                    "tools": [
                        {
                            "name": "lookup",
                            "description": "Read fixture",
                            "parameters": {"type": "object"},
                            "execute": lookup,
                        }
                    ],
                    "serverTools": [
                        {
                            "type": "web_search",
                            "name": "generic",
                            "search_context_size": "low",
                        }
                    ],
                    "toolChoice": {"type": "tool", "name": "lookup"},
                    "extraBody": {
                        "model": "wrong",
                        "input": [],
                        "store": True,
                        "truncation": "auto",
                    },
                }
            )
        ]
        path, authorized, request_id, body = calls[0]
        assert (path, authorized, request_id) == ("/v1/responses", True, "fixture-id")
        assert body == {
            "model": "fixture",
            "input": [
                {"role": "developer", "content": "Instructions"},
                {"role": "user", "content": "Fixture"},
            ],
            "store": False,
            "truncation": "auto",
            "max_output_tokens": 90,
            "include": ["reasoning.encrypted_content"],
            "safety_identifier": "fixture-user",
            "reasoning": {"effort": "low"},
            "tools": [
                {
                    "type": "function",
                    "name": "lookup",
                    "description": "Read fixture",
                    "parameters": {"type": "object"},
                    "strict": False,
                },
                {"type": "web_search", "search_context_size": "low"},
            ],
            "tool_choice": {"type": "function", "name": "lookup"},
        }
        assert [event["type"] for event in events] == ["text", "tool_use", "done"]
        assert events[0]["content"] == "Output" and events[1]["input"] == {
            "item": "fixture"
        }
        assert events[-1]["usage"] == NORMALIZED
        assert events[-1]["provider"] == {
            "requestId": "fixture-id",
            "responseId": "response-1",
            "traceId": "openai-trace",
            "model": "fixture-revision",
            "endpoint": origin + "/v1/responses",
        }

        history = [
            {"role": "assistant", "content": [events[1]]},
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "call-1", "content": "done"}
                ],
            },
        ]
        replay = responses_input(history, "fixture")
        assert replay[:2] == [REASONING, SEARCH] and replay[-1] == {
            "type": "function_call_output",
            "call_id": "call-1",
            "output": "done",
        }
        assert responses_input(history, "different") == replay[1:]
        streamed = [event async for event in chat.chat({"messages": history})]
        assert calls[-1][-1]["input"] == replay
        assert {"type": "tool_use_start", "id": "call-1", "name": "lookup"} in streamed
        assert any(event["type"] == "keep_alive" for event in streamed)
        assert [
            event["usage"]["webSearchRequests"]
            for event in streamed
            if event["type"] == "usage"
        ] == [1]
        assert streamed[-1]["type"] == "done" and streamed[-1]["usage"] == NORMALIZED
        incomplete = [
            event async for event in chat.chat({"messages": [], "model": "truncated"})
        ]
        assert incomplete[-1]["type"] == "error"
    finally:
        await chat.close()


async def test_openai_quota_failure_and_compatible_default(openai_receiver, caplog):
    origin, key, calls = openai_receiver
    waits = []
    openai = OpenAIChat(
        base_url=origin, api_key=key, api="responses", quota_semantics="openai",
        on_rate_limit=waits.append,
    )
    compatible = OpenAIChat(base_url=origin, api_key="")
    try:
        rejected = [
            event async for event in openai.chat({"messages": [], "model": "quota"})
        ]
        assert len(calls) == 1 and not waits[0]["willRetry"]
        assert (
            rejected[0]["type"] == "error"
            and key not in rejected[0]["message"]
            and key not in caplog.text
        )
        events = [
            event
            async for event in compatible.chat(
                {
                    "messages": [],
                    "stream": False,
                    "endUserId": "opaque",
                    "maxTokens": 13,
                }
            )
        ]
        assert calls[1][0:2] == ("/v1/chat/completions", False)
        assert (
            calls[1][-1]["max_completion_tokens"] == 13
            and calls[1][-1]["safety_identifier"] == "opaque"
        )
        assert events[0]["content"] == "Compatible" and events[-1]["usage"] == {
            "inputTokens": 8,
            "outputTokens": 7,
            "cacheReadInputTokens": 4,
        }
    finally:
        await openai.close()
        await compatible.close()


@pytest.mark.parametrize(
    ("mode", "stream"),
    [("responses", True), ("responses", False), ("chat-completions", False)],
)
async def test_openai_wire_and_output_match_typescript(openai_receiver, mode, stream):
    fixture = os.getenv("MOLECULE_TEST_OPENAI_JS_DIR")
    node = shutil.which("node")
    if not fixture or not node or not Path(fixture, "dist/index.js").is_file():
        pytest.skip("The compiled original OpenAI adapter is required")
    origin, key, calls = openai_receiver
    params = {
        "model": "fixture",
        "requestId": "exact-wire-request",
        "endUserId": "opaque-user",
        "stream": stream,
        "messages": [{"role": "user", "content": "Fixture"}],
        "system": "Fixture instructions",
        "maxTokens": 90,
        "thinking": {"type": "enabled", "budgetTokens": 20, "effort": "low"},
        "extraBody": {"model": "ignored", "store": False},
    }
    if mode == "responses":
        params["serverTools"] = [{"type": "web_search", "name": "search"}]
    provider = OpenAIChat(base_url=origin, api_key=key, api=mode)
    try:
        expected = [event async for event in provider.chat(params)]
        assert expected[-1]["type"] == "done"
    finally:
        await provider.close()
    expected_calls = list(calls)
    calls.clear()
    script = r"""
        import {readFileSync} from 'node:fs';
        import {createProvider} from './dist/index.js';
        const {baseUrl, key, params, api} = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({apiKey: key, baseUrl, api});
        const events = [];
        for await (const event of provider.chat(params)) events.push(event);
        process.stdout.write(JSON.stringify(events));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, cwd=fixture, env={},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    wire = json.dumps({"baseUrl": origin, "key": key, "params": params, "api": mode}).encode()
    output, diagnostics = await asyncio.wait_for(child.communicate(wire), 15)
    assert child.returncode == 0, "The original OpenAI fixture did not complete"
    assert key.encode() not in output + diagnostics
    assert calls == expected_calls

    def delivered(events):
        return [
            {key: value for key, value in event.items() if key != "provider" or stream}
            for event in events if event["type"] not in {"keep_alive", "usage"}
        ]

    assert delivered(json.loads(output)) == delivered(expected)


async def test_credentialed_openai_response():
    if not os.getenv("OPENAI_API_KEY"):
        pytest.skip("OPENAI_API_KEY is required for live OpenAI verification")
    provider = OpenAIChat(timeout_ms=20_000)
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
            pytest.fail("OpenAI returned no text")
    finally:
        await provider.close()
