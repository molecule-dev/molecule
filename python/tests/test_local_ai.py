"""Verify local chat and streaming event normalization over real HTTP."""

import asyncio
import json
import os
import shutil
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.local_ai import LocalAI


def _events(*items):
    return "".join(
        f"data: {json.dumps(item, ensure_ascii=False)}\r\n\r\n" for item in items
    )


@pytest.fixture
def model_receiver():
    key = uuid4().hex
    calls = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, media, body, **headers):
            self.send_response(status)
            self.send_header("Content-Type", media)
            self.send_header("x-request-id", "fixture-trace")
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body.encode())

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (
                    self.path,
                    data,
                    self.headers.get("x-mol-request-id"),
                    self.headers.get("Authorization") == f"Bearer {key}",
                    "Authorization" in self.headers,
                )
            )
            if (
                data["model"] == "limited"
                and sum(call[1]["model"] == "limited" for call in calls) == 1
            ):
                self.reply(
                    429,
                    "application/json",
                    json.dumps({"error": key}),
                    **{"Retry-After": "0"},
                )
                return
            if data["model"] == "denied":
                self.reply(403, "application/json", json.dumps({"error": key}))
                return
            if data["stream"] is False:
                payload = {
                    "id": "response-1",
                    "model": "fixture-revision",
                    "choices": [
                        {
                            "message": {
                                "content": "Answer",
                                "tool_calls": [
                                    {
                                        "id": "call-next",
                                        "function": {
                                            "name": "lookup",
                                            "arguments": '{"item":"result"}',
                                        },
                                    },
                                ],
                            }
                        }
                    ],
                    "usage": {
                        "prompt_tokens": 15,
                        "completion_tokens": 6,
                        "prompt_tokens_details": {"cached_tokens": 2},
                    },
                }
                self.reply(200, "application/json", json.dumps(payload))
                return
            partial = _events(
                {"id": "stream-2", "choices": [{"delta": {"content": "Partial"}}]}
            )
            if data["model"] == "truncated":
                self.reply(200, "text/event-stream", partial)
                return
            response = (
                ": heartbeat\r\n\r\n"
                + _events(
                    {
                        "id": "stream-1",
                        "model": "fixture-revision",
                        "choices": [{"delta": {"role": "assistant"}}],
                    },
                    {
                        "choices": [
                            {"delta": {"reasoning_content": "Reviewing fixture"}}
                        ]
                    },
                    {"choices": [{"delta": {"content": "Hello õ"}}]},
                    {
                        "choices": [
                            {
                                "delta": {
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call-now",
                                            "function": {
                                                "name": "lookup",
                                                "arguments": '{"item":',
                                            },
                                        }
                                    ]
                                }
                            }
                        ]
                    },
                    {
                        "choices": [
                            {
                                "delta": {
                                    "tool_calls": [
                                        {"index": 0, "function": {"arguments": '"õ"}'}}
                                    ]
                                }
                            }
                        ]
                    },
                    {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
                    {
                        "choices": [],
                        "usage": {
                            "prompt_tokens": 12,
                            "completion_tokens": 7,
                            "completion_tokens_details": {"reasoning_tokens": 3},
                        },
                    },
                )
                + "data: [DONE]\r\n\r\n"
            )
            self.reply(200, "text/event-stream", response)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", key, calls
        finally:
            server.shutdown()
            worker.join(timeout=1)


async def test_local_ai_preserves_wire_fields_tool_history_and_usage(model_receiver):
    origin, key, calls = model_receiver
    provider = LocalAI(base_url=origin, api_key=key, model="fixture")

    async def lookup(input):
        raise AssertionError("The provider must return tool requests to the caller")

    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "system": "Test instructions",
                    "stream": False,
                    "requestId": "fixture-id",
                    "endUserId": "opaque-1",
                    "maxTokens": 512,
                    "temperature": 0.1,
                    "thinking": {
                        "type": "enabled",
                        "budgetTokens": 30,
                        "effort": "low",
                    },
                    "extraBody": {
                        "model": "wrong",
                        "messages": [],
                        "stream": True,
                        "max_completion_tokens": 2,
                        "top_p": 0.6,
                    },
                    "tools": [
                        {
                            "name": "lookup",
                            "description": "Look up a fixture",
                            "parameters": {"type": "object"},
                            "execute": lookup,
                        }
                    ],
                    "toolChoice": {"type": "tool", "name": "lookup"},
                    "messages": [
                        {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": "previous",
                                    "name": "lookup",
                                    "input": {"item": "start"},
                                }
                            ],
                        },
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "tool_result",
                                    "tool_use_id": "previous",
                                    "content": {"state": "ok"},
                                },
                                {
                                    "type": "image",
                                    "mediaType": "image/png",
                                    "data": "fixture",
                                },
                            ],
                        },
                    ],
                }
            )
        ]
        assert [event["type"] for event in events] == ["text", "tool_use", "done"]
        assert events[1] == {
            "type": "tool_use",
            "id": "call-next",
            "name": "lookup",
            "input": {"item": "result"},
        }
        assert events[-1]["usage"] == {
            "inputTokens": 13,
            "outputTokens": 6,
            "cacheReadInputTokens": 2,
        }
        assert events[-1]["provider"] == {
            "requestId": "fixture-id",
            "responseId": "response-1",
            "traceId": "fixture-trace",
            "model": "fixture-revision",
            "endpoint": origin,
        }
        path, body, request_id, authenticated, present = calls[0]
        assert (path, request_id, authenticated, present) == (
            "/v1/chat/completions",
            "fixture-id",
            True,
            True,
        )
        assert (
            body["user"] == "opaque-1"
            and body["top_p"] == 0.6
            and body["max_tokens"] == 512
        )
        assert (
            body["model"] == "fixture"
            and body["stream"] is False
            and "max_completion_tokens" not in body
        )
        assert body["reasoning_effort"] == "low"
        assert (
            body["messages"][1]["tool_calls"][0]["function"]["arguments"]
            == '{"item":"start"}'
        )
        assert body["messages"][2] == {
            "role": "tool",
            "tool_call_id": "previous",
            "content": '{"state":"ok"}',
        }
        assert body["messages"][3]["content"] == [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,fixture"}}
        ]
        assert body["tool_choice"] == {
            "type": "function",
            "function": {"name": "lookup"},
        }
    finally:
        await provider.close()


async def test_local_ai_matches_typescript_with_optional_auth(model_receiver):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_LOCAL_AI_JS_DIR")
    if not node or not fixture or not Path(fixture, "dist/index.js").is_file():
        pytest.skip("The compiled original local model adapter is required")
    origin, key, calls = model_receiver
    payload = {
        "system": "Fixture instructions",
        "messages": [{"role": "user", "content": "Fixture"}],
        "maxTokens": 128,
        "requestId": "same-local-request",
        "endUserId": "local-fixture-user",
        "toolChoice": "auto",
        "stop": ["one", "two", "three", "four", "five"],
        "extraBody": {"model": "ignored", "messages": [], "max_completion_tokens": 5, "top_p": 0.4},
    }
    scenarios = [{"apiKey": key, "stream": False}, {"apiKey": "", "stream": True}]
    expected = []
    for scenario in scenarios:
        provider = LocalAI(base_url=origin, api_key=scenario["apiKey"], model="fixture")
        try:
            expected.append([event async for event in provider.chat({**payload, "stream": scenario["stream"]})])
        finally:
            await provider.close()
    expected_calls = list(calls)
    calls.clear()
    script = r"""
        import {readFileSync} from 'node:fs';
        import {createProvider} from './dist/index.js';
        const { origin, payload, scenarios } = JSON.parse(readFileSync(0, 'utf8'));
        const batches = [];
        for (const { apiKey, stream } of scenarios) {
          const provider = createProvider({apiKey, model: 'fixture', baseUrl: origin});
          const events = [];
          for await (const event of provider.chat({...payload, stream})) events.push(event);
          batches.push(events);
        }
        process.stdout.write(JSON.stringify(batches));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, cwd=fixture, env={},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    wire = json.dumps({"origin": origin, "payload": payload, "scenarios": scenarios}).encode()
    output, diagnostics = await asyncio.wait_for(child.communicate(wire), 15)
    assert child.returncode == 0, "The original local model fixture did not complete"
    assert key.encode() not in output + diagnostics
    assert calls == expected_calls

    def delivered(batches):
        return [[event for event in events if event["type"] not in {"keep_alive", "usage"}] for events in batches]

    assert delivered(json.loads(output)) == delivered(expected)


async def test_local_ai_stream_events_retry_and_cancellation(model_receiver, caplog):
    origin, key, calls = model_receiver
    waits, statuses = [], []
    provider = LocalAI(base_url=origin, api_key="", on_rate_limit=waits.append)
    try:
        events = [
            event
            async for event in provider.chat(
                {"messages": [], "model": "limited", "onProviderWait": waits.append}
            )
        ]
        assert len(calls) == 2 and all(not call[-1] for call in calls)
        assert len(waits) == 2 and waits[0] == waits[1]
        assert (
            waits[0]["status"] == 429
            and waits[0]["willRetry"]
            and waits[0]["retryInMs"] == 0
        )
        assert [event["type"] for event in events[:4]] == [
            "keep_alive",
            "keep_alive",
            "thinking",
            "text",
        ]
        assert events[3]["content"] == "Hello õ"
        deltas = [event for event in events if event["type"] == "tool_input_delta"]
        assert [event["text"] for event in deltas] == ['{"item":', '"õ"}']
        assert [event["chars"] for event in deltas] == [8, 4]
        assert events[-2] == {
            "type": "tool_use",
            "id": "call-now",
            "name": "lookup",
            "input": {"item": "õ"},
        }
        assert events[-1]["type"] == "done" and events[-1]["usage"] == {
            "inputTokens": 12,
            "outputTokens": 7,
            "reasoningOutputTokens": 3,
            "cacheReadInputTokens": 0,
        }
        assert calls[-1][1]["stream_options"] == {"include_usage": True}

        truncated = [
            event
            async for event in provider.chat({"messages": [], "model": "truncated"})
        ]
        assert truncated[0] == {"type": "text", "content": "Partial"}
        assert truncated[-1]["type"] == "error"
        refused = [
            event
            async for event in provider.chat(
                {
                    "messages": [],
                    "model": "denied",
                    "onProviderHttpError": lambda status, detail: statuses.append(
                        (status, detail)
                    ),
                }
            )
        ]
        assert statuses == [(403, "HTTP 403")] and refused[0]["type"] == "error"
        assert key not in refused[0]["message"] and key not in caplog.text
        signal = asyncio.Event()
        signal.set()
        cancelled = [
            event async for event in provider.chat({"messages": [], "signal": signal})
        ]
        assert "cancelled" in cancelled[0]["message"] and len(calls) == 4
    finally:
        await provider.close()


async def test_live_local_model():
    if not os.getenv("LOCAL_AI_BASE_URL") and not os.getenv("OLLAMA_BASE_URL"):
        pytest.skip("No local model endpoint is configured")
    provider = LocalAI(timeout_ms=20_000)
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [{"role": "user", "content": "Say hello."}],
                    "maxTokens": 16,
                }
            )
        ]
        if not any(event["type"] == "text" for event in events):
            pytest.fail("The local model returned no text")
    finally:
        await provider.close()
