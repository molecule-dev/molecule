"""Verify hosted Chat Completions vendors against a credential-safe receiver."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.vendor_ai import (
    AlibabaAI,
    DeepSeekAI,
    MiniMaxAI,
    MoonshotAI,
    XaiAI,
    ZhipuAI,
)


@pytest.fixture
def vendor_receiver():
    key = uuid4().hex
    calls = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (self.path, self.headers.get("Authorization") == f"Bearer {key}", body)
            )
            usage = {
                "prompt_tokens": 10,
                "completion_tokens": 4,
                "prompt_tokens_details": {"cached_tokens": 2},
            }
            if body["stream"]:
                frames = [
                    {
                        "model": "served-fixture",
                        "choices": [{"delta": {"reasoning_content": "Review"}}],
                    },
                    {
                        "id": "vendor-reply",
                        "choices": [
                            {"delta": {"content": "Fixture"}, "finish_reason": "stop"}
                        ],
                    },
                    {"choices": [], "usage": usage},
                ]
                body = (
                    ": ping\n\n"
                    + "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)
                    + "data: [DONE]\n\n"
                )
                media = "text/event-stream"
            else:
                body = json.dumps(
                    {
                        "id": "vendor-reply",
                        "choices": [{"message": {"content": "Fixture"}}],
                        "usage": usage,
                    }
                )
                media = "application/json"
            self.send_response(200)
            self.send_header("Content-Type", media)
            self.end_headers()
            self.wfile.write(body.encode())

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


async def _noop(input):
    raise AssertionError("Model adapters must not execute caller tools")


@pytest.mark.parametrize(
    ("factory", "model", "expected"),
    [
        (XaiAI, "grok-4.7", {"reasoning_effort": "high"}),
        (AlibabaAI, "qwen4-max", {"enable_thinking": True, "thinking_budget": 14_000}),
        (
            MiniMaxAI,
            "minimax-m3",
            {"thinking": {"type": "adaptive"}, "reasoning_split": True},
        ),
        (ZhipuAI, "glm-5.4", {"reasoning_effort": "high"}),
        (MoonshotAI, "kimi-k3", {}),
        (
            DeepSeekAI,
            "deepseek-flash",
            {"thinking": {"type": "enabled"}, "reasoning_effort": "max"},
        ),
    ],
)
async def test_vendor_chat_stream_and_native_fields(
    vendor_receiver, factory, model, expected
):
    origin, key, calls = vendor_receiver
    provider = factory(
        api_key=key, base_url=origin + "/service", model_map={model: "remote-model"}
    )
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "model": model,
                    "maxTokens": 256,
                    "requestId": "request",
                    "endUserId": "opaque",
                    "system": "Instructions",
                    "cacheControl": {"type": "ephemeral"},
                    "temperature": 0.2,
                    "messages": [
                        {
                            "role": "assistant",
                            "content": "Earlier answer",
                            "reasoning": "Recorded context",
                        },
                        {"role": "user", "content": "Fixture"},
                    ],
                    "thinking": {"type": "enabled", "budgetTokens": 14_000},
                    "tools": [
                        {
                            "name": "lookup",
                            "description": "Use a fixture",
                            "parameters": {"type": "object"},
                            "execute": _noop,
                        }
                    ],
                    "serverTools": [
                        {"type": "web_search", "name": "site_search", "max_uses": 2}
                    ],
                    "toolChoice": "required",
                    "stop": [str(index) for index in range(20)],
                }
            )
        ]
        path, authenticated, request = calls[0]
        assert path == "/service" + (
            "/v4/chat/completions" if factory is ZhipuAI else "/v1/chat/completions"
        )
        assert (
            authenticated
            and request["model"] == "remote-model"
            and request["user"] == "opaque"
        )
        assert (
            request["max_tokens" if factory is DeepSeekAI else "max_completion_tokens"]
            == 256
        )
        assert all(request[key] == value for key, value in expected.items())
        assert request["tools"][0]["function"]["name"] == "lookup"
        assert (
            "temperature" in request
            if factory is MoonshotAI
            else "temperature" not in request
        )
        if factory is ZhipuAI:
            assert request["tools"][-1] == {
                "type": "web_search",
                "web_search": {"max_uses": 2},
            }
        if factory in (AlibabaAI, MiniMaxAI):
            assert request["messages"][0]["content"][0]["cache_control"] == {
                "type": "ephemeral"
            }
        if factory in (DeepSeekAI, MoonshotAI):
            assert request["messages"][1]["reasoning_content"] == "Recorded context"
        if factory is DeepSeekAI:
            assert "tool_choice" not in request and len(request["stop"]) == 16
        else:
            assert request["tool_choice"] == "required"
        assert [event["type"] for event in events] == [
            "keep_alive",
            "thinking",
            "text",
            "usage",
            "done",
        ]
        assert events[-1]["usage"] == {
            "inputTokens": 8,
            "outputTokens": 4,
            "cacheReadInputTokens": 2,
        }
        assert events[-1]["provider"]["responseId"] == "vendor-reply"
    finally:
        await provider.close()


async def test_vendor_non_reasoning_and_key_requirements(vendor_receiver, monkeypatch):
    origin, key, calls = vendor_receiver
    monkeypatch.setenv("KIMI_REASONING_EFFORT", "disabled")
    settings = [
        (
            AlibabaAI,
            "qwen4-max",
            {
                "enable_thinking": False,
                "chat_template_kwargs": {"enable_thinking": False},
            },
        ),
        (
            MiniMaxAI,
            "minimax-m3",
            {
                "thinking": {"type": "disabled"},
                "chat_template_kwargs": {"enable_thinking": False},
            },
        ),
        (MoonshotAI, "kimi-k2.6", {"thinking": {"type": "disabled"}}),
        (DeepSeekAI, "deepseek-flash", {"thinking": {"type": "disabled"}}),
    ]
    for factory, model, expected in settings:
        provider = factory(
            api_key=key,
            base_url=origin,
            completions_path="/proxy/chat",
            supports_server_tools=False,
        )
        try:
            answer = [
                event
                async for event in provider.chat(
                    {
                        "model": model,
                        "stream": False,
                        "messages": [],
                        "tools": [
                            {
                                "name": "lookup",
                                "description": "Fixture",
                                "parameters": {},
                                "execute": _noop,
                            }
                        ],
                        "serverTools": [{"type": "web_search", "name": "fixture"}],
                        "toolChoice": "required",
                    }
                )
            ]
            path, _, request = calls[-1]
            assert path == "/proxy/chat" and len(request["tools"]) == 1
            assert all(request[key] == value for key, value in expected.items())
            assert answer[0] == {"type": "text", "content": "Fixture"}
        finally:
            await provider.close()
    missing = XaiAI(api_key="", base_url=origin)
    try:
        answer = [event async for event in missing.chat({"messages": []})]
        assert "XAI_API_KEY" in answer[0]["message"] and len(calls) == 4
    finally:
        await missing.close()


@pytest.mark.parametrize(
    "factory", [XaiAI, AlibabaAI, MiniMaxAI, ZhipuAI, MoonshotAI, DeepSeekAI]
)
async def test_credentialed_vendor_model(factory):
    if not any(os.getenv(name) for name in factory.environments):
        pytest.skip(
            f"{factory.environments[0]} is required for this live model verification"
        )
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
            pytest.fail(f"The {factory.name} endpoint returned no text")
    finally:
        await provider.close()
