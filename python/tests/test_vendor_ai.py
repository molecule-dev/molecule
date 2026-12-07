"""Verify hosted Chat Completions vendors against a credential-safe receiver."""

import json
import os
from asyncio import Event, get_running_loop
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from time import sleep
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
            if "max_tokens" in body:
                usage.update(prompt_cache_hit_tokens=0, prompt_cache_miss_tokens=10)
                usage["server_tool_use"] = {"tool_search": 2}
            scenario = body.get("fixture")
            status = body.get("fixtureStatus")
            if scenario == "credit-and-load" and len(calls) <= 3:
                status = (402, 503, 402)[len(calls) - 1]
            if status:
                payload = json.dumps(
                    {"error": {"message": f"{body.get('fixtureDetail', '')} {key}"}}
                ).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Retry-After", "0")
                self.end_headers()
                self.wfile.write(payload)
                return
            if scenario == "slow-headers" and len(calls) == 1:
                sleep(0.5)
                return
            if scenario in ("no-content", "after-content", "bytes-after-content"):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                with suppress(OSError):
                    if scenario == "no-content":
                        for _ in range(12):
                            self.wfile.write(b": keep alive\n\n")
                            self.wfile.flush()
                            sleep(0.04)
                    else:
                        self.wfile.write(
                            b'data: {"choices":[{"delta":{"content":"Draft"}}]}\n\n'
                        )
                        self.wfile.flush()
                        if scenario == "after-content":
                            sleep(0.5)
                        else:
                            self.wfile.write(b":")
                            for _ in range(8):
                                sleep(0.05)
                                self.wfile.write(b" .")
                                self.wfile.flush()
                            self.wfile.write(
                                b'\n\ndata: {"choices":[{"finish_reason":"stop"}]}\n\n'
                            )
                return
            choice = {"finish_reason": "stop"}
            if scenario == "truncated":
                choice = {}
            elif scenario == "limited":
                choice = {"finish_reason": "length"}
            elif scenario == "malformed-parallel":
                choice = {"finish_reason": "tool_calls"}
            reply = {"content": "Fixture"}
            if scenario == "malformed-parallel":
                reply["tool_calls"] = [
                    {
                        "index": 0,
                        "id": "valid",
                        "function": {"name": "lookup", "arguments": "{}"},
                    },
                    {
                        "index": 1,
                        "id": "invalid",
                        "function": {"name": "lookup", "arguments": "[]"},
                    },
                ]
            identity = (
                {"request_id": "fixture-other-request"} if scenario == "foreign" else {}
            )
            if body["stream"]:
                frames = [
                    {
                        **identity,
                        "model": "served-fixture",
                        "choices": [{"delta": {"reasoning_content": "Review"}}],
                    },
                    {
                        "id": "vendor-reply",
                        "choices": [{"delta": reply, **choice}],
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
                        **identity,
                        "id": "vendor-reply",
                        "choices": [{"message": reply, **choice}],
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
            assert request["tools"][-1] == {
                "type": "deepseek_web_search",
                "max_uses": 2,
            }
        else:
            assert request["tool_choice"] == "required"
        assert [event["type"] for event in events] == [
            "keep_alive",
            "thinking",
            "text",
            "keep_alive" if factory is DeepSeekAI else "usage",
            "done",
        ]
        usage = {
            "inputTokens": 8,
            "outputTokens": 4,
            "cacheReadInputTokens": 2,
        }
        if factory is DeepSeekAI:
            usage.update(inputTokens=10, cacheReadInputTokens=0, webSearchRequests=2)
        assert events[-1]["usage"] == usage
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


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize(
    ("scenario", "message"),
    [
        ("truncated", "ended before completion"),
        ("limited", "output token limit"),
        ("malformed-parallel", "invalid tool call"),
        ("foreign", "different request"),
    ],
)
async def test_deepseek_rejects_incomplete_or_misdirected_replies(
    vendor_receiver, stream, scenario, message
):
    origin, key, calls = vendor_receiver
    provider = DeepSeekAI(api_key=key, base_url=origin)
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [],
                    "stream": stream,
                    "extraBody": {"fixture": scenario},
                }
            )
        ]
        assert len(calls) == 1
        assert events[-1]["type"] == "error"
        assert message in events[-1]["message"]
        assert not any(event["type"] in ("done", "tool_use") for event in events)
        if scenario == "foreign":
            assert not any(event["type"] in ("text", "thinking") for event in events)
    finally:
        await provider.close()


async def test_deepseek_filters_search_choice_and_replays_vision_messages(
    vendor_receiver,
):
    origin, key, calls = vendor_receiver
    provider = DeepSeekAI(api_key=key, base_url=origin)
    search = {"type": "web_search", "name": "search"}
    function = {
        "name": "lookup",
        "description": "Fixture",
        "parameters": {},
        "execute": _noop,
    }
    try:
        async for _ in provider.chat(
            {"messages": [], "tools": [function], "serverTools": [search]}
        ):
            pass
        assert [tool["type"] for tool in calls[-1][2]["tools"]] == ["function"]
        events = [
            event
            async for event in provider.chat(
                {
                    "stream": False,
                    "toolChoice": "required",
                    "serverTools": [search],
                    "thinking": {"type": "enabled", "budgetTokens": 4000},
                    "messages": [
                        {"role": "assistant", "content": "Previous turn"},
                        {
                            "role": "user",
                            "content": [
                                {
                                    "type": "image",
                                    "mediaType": "image/png",
                                    "data": "AA==",
                                }
                            ],
                        },
                    ],
                }
            )
        ]
        request = calls[-1][2]
        assert "tool_choice" not in request
        assert request["tools"] == [{"type": "deepseek_web_search"}]
        assert request["messages"][0]["reasoning_content"] == ""
        assert request["messages"][1]["content"] == [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA=="}}
        ]
        assert events[-1]["usage"]["webSearchRequests"] == 2
    finally:
        await provider.close()


@pytest.mark.parametrize(
    ("scenario", "count", "phases", "last_event"),
    [
        ("slow-headers", 2, ["before_content"], "done"),
        ("no-content", 2, ["before_content", "before_content"], "error"),
        ("after-content", 1, ["after_content"], "error"),
        ("bytes-after-content", 1, [], "done"),
    ],
)
async def test_deepseek_first_content_and_socket_silence(
    vendor_receiver, scenario, count, phases, last_event
):
    origin, key, calls = vendor_receiver
    notices = []
    provider = DeepSeekAI(
        api_key=key,
        base_url=origin,
        on_stream_stall=notices.append,
        first_token_timeout_ms=240,
        stream_silence_timeout_ms=240,
    )
    try:
        events = [
            event
            async for event in provider.chat(
                {"messages": [], "extraBody": {"fixture": scenario}}
            )
        ]
        assert len(calls) == count
        assert [row["phase"] for row in notices] == phases
        assert [row["attempt"] for row in notices] == list(range(1, 1 + len(phases)))
        assert [row["willRetry"] for row in notices] == [
            phase == "before_content" and index == 0
            for index, phase in enumerate(phases)
        ]
        assert events[-1]["type"] == last_event
        if scenario == "no-content":
            assert all(row["keepAlives"] > 0 for row in notices)
        if scenario == "after-content":
            assert notices[0]["streamedChars"] == 5
    finally:
        await provider.close()


@pytest.mark.parametrize(
    ("status", "upstream", "message"),
    [
        (400, "context length exceeded", "Conversation too long"),
        (401, "invalid authentication", "API key was rejected"),
        (402, "billing", "credit balance too low"),
        (500, "server failure", "temporarily overloaded"),
    ],
)
async def test_deepseek_types_http_errors_without_returning_upstream_content(
    vendor_receiver, status, upstream, message
):
    origin, key, calls = vendor_receiver
    provider = DeepSeekAI(api_key=key, base_url=origin, wait_for_credit=True)
    notices = []
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [],
                    "extraBody": {"fixtureStatus": status, "fixtureDetail": upstream},
                    "onProviderHttpError": lambda *args: notices.append(args),
                }
            )
        ]
        assert len(calls) == 1 and len(events) == 1
        assert events[0]["type"] == "error" and message in events[0]["message"]
        assert notices == [(status, events[0]["message"])]
        assert key not in repr((events, notices))
    finally:
        await provider.close()


async def test_deepseek_credit_and_overload_budgets_are_independent(
    vendor_receiver, monkeypatch
):
    origin, key, calls = vendor_receiver
    notices, waits = [], []
    monkeypatch.setattr("molecule_api.bonds.vendor_ai.randrange", lambda _: 0)
    provider = DeepSeekAI(
        api_key=key, base_url=origin, wait_for_credit=True, on_rate_limit=notices.append
    )
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [],
                    "signal": Event(),
                    "extraBody": {"fixture": "credit-and-load"},
                    "onProviderWait": waits.append,
                }
            )
        ]
        assert len(calls) == 4 and all(call == calls[0] for call in calls)
        assert events[-1]["type"] == "done"
        assert waits == notices
        assert [(notice["status"], notice["attempt"]) for notice in notices] == [
            (402, 1),
            (503, 1),
            (402, 2),
        ]
        assert all(notice["willRetry"] for notice in notices)
    finally:
        await provider.close()


@pytest.mark.parametrize("scenario", ["slow-headers", "after-content"])
async def test_deepseek_cancellation_during_pending_io(vendor_receiver, scenario):
    origin, key, calls = vendor_receiver
    signal = Event()
    stalls = []
    provider = DeepSeekAI(api_key=key, base_url=origin, on_stream_stall=stalls.append)
    timeout = get_running_loop().call_later(0.1, signal.set)
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "messages": [],
                    "signal": signal,
                    "extraBody": {"fixture": scenario},
                }
            )
        ]
        assert len(calls) == 1 and stalls == []
        assert events[-1] == {
            "type": "error",
            "message": "The model request was cancelled.",
        }
    finally:
        timeout.cancel()
        await provider.close()


@pytest.mark.parametrize(
    ("options", "model", "media_type", "known"),
    [
        ({}, "deepseek-flash", "IMAGE/PNG", True),
        (
            {"model_map": {"custom": "deepseek-v4-flash-vision-exp"}},
            "custom",
            "image/gif",
            True,
        ),
        (
            {"base_url": "https://api.deepseek.com:443"},
            "deepseek-flash",
            "image/webp",
            True,
        ),
        (
            {"base_url": "https://api.deepseek.com:8080"},
            "deepseek-flash",
            "image/png",
            False,
        ),
        (
            {"base_url": "https://compatible.example"},
            "deepseek-flash",
            "image/png",
            False,
        ),
        ({"completions_path": "/proxy/chat"}, "deepseek-flash", "image/png", False),
        ({}, "deepseek-flash", "application/pdf", False),
        ({}, "deepseek-pro", "image/png", False),
    ],
)
async def test_deepseek_estimates_images_only_on_documented_endpoints(
    options, model, media_type, known
):
    provider = DeepSeekAI(api_key="", **options)
    try:
        assert provider.estimate_image_input_tokens(
            {"model": model, "mediaType": media_type}
        ) == ({"known": True, "upperBoundTokens": 1024} if known else {"known": False})
    finally:
        await provider.close()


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
