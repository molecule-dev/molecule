"""Verify hosted Chat Completions vendors against a credential-safe receiver."""

import json
import os
import shutil
import subprocess
from asyncio import Event, create_task, gather, timeout, to_thread
from asyncio import sleep as async_sleep
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from uuid import uuid4

import pytest
from molecule_api.bonds.vendor_ai import (
    AlibabaAI,
    DeepSeekAI,
    HostedChatWithResponses,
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
            if self.path.endswith("/v1/responses"):
                self.model_studio_response(body)
                return
            usage = {
                "prompt_tokens": 10,
                "completion_tokens": 4,
                "prompt_tokens_details": {"cached_tokens": 2},
            }
            if "max_tokens" in body:
                usage.update(prompt_cache_hit_tokens=0, prompt_cache_miss_tokens=10)
                usage["server_tool_use"] = {"tool_search": 2}
            scenario = body.get("fixture")
            if scenario == "alibaba-explicit-cache":
                usage["prompt_tokens_details"].update(body["fixtureUsage"])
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
            if scenario in ("cancel-slow-headers", "cancel-after-content"):
                self.connection.settimeout(5)
                with suppress(OSError):
                    if scenario == "cancel-after-content":
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.end_headers()
                        self.wfile.write(
                            b'data: {"choices":[{"delta":{"content":"Draft"}}]}\n\n'
                        )
                        self.wfile.flush()
                    self.rfile.read(1)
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

        def model_studio_response(self, request):
            vendor = request.get("fixtureVendor")
            reasoning = {
                "id": "reasoning-1",
                "type": "reasoning",
                "summary": [{"type": "summary_text", "text": "Fixture reasoning"}],
            }
            if vendor == "minimax":
                reasoning["content"] = [{"type": "reasoning_text", "text": "Fixture reasoning"}]
            search = {"id": "search-1", "type": "web_search_call"}
            function = {
                "id": "tool-1",
                "type": "function_call",
                "call_id": "fixture-call",
                "name": "lookup",
                "arguments": '{"query":"fixture"}',
            }
            response = {
                "id": "response-fixture",
                "status": "completed",
                "output": [reasoning, search, function],
                "usage": {
                    "input_tokens": 12,
                    "input_tokens_details": {
                        "cached_tokens": 2,
                        "cache_write_tokens": 3,
                    },
                    "output_tokens": 4,
                    "x_tools": {"web_search": {"count": 99}},
                },
                "tool_usage": {"web_search": {"num_requests": 2}},
            }
            if vendor == "xai":
                response["usage"]["server_side_tool_usage_details"] = {"web_search_calls": 3}
            if request.get("fixtureForeign"):
                response["user"] = "different-fixture-user"
            if request.get("stream"):
                frames = [
                    {
                        "type": "response.reasoning_summary_text.delta"
                        if vendor in {"xai", "moonshot"}
                        else "response.reasoning_text.delta",
                        "delta": "Fixture reasoning",
                    },
                    {"type": "response.output_item.done", "item": reasoning},
                    {"type": "response.output_item.added", "item": search},
                    {"type": "response.output_item.done", "item": search},
                    {"type": "response.output_item.added", "item": function},
                    {"type": "response.output_item.done", "item": function},
                    {"type": "response.completed", "response": response},
                ]
                if vendor:
                    identity = {key: response[key] for key in ("id", "user") if key in response}
                    if vendor == "minimax":
                        identity["metadata"] = request.get("metadata")
                    frames.insert(0, {"type": "response.created", "response": identity})
                body = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)
                media = "text/event-stream"
            else:
                body = json.dumps(response)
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


@pytest.mark.parametrize("stream", [True, False])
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
    vendor_receiver, factory, model, expected, stream
):
    origin, key, calls = vendor_receiver
    model_map = {} if factory is XaiAI else {model: "remote-model"}
    provider = factory(
        api_key=key, base_url=origin + "/service", model_map=model_map
    )
    params = {
        "model": model,
        "stream": stream,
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
            }
        ],
        "serverTools": [{"type": "web_search", "name": "site_search", "max_uses": 2}],
        "toolChoice": "required",
        "stop": [str(index) for index in range(20)],
    }
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    **params,
                    "tools": [{**tool, "execute": _noop} for tool in params["tools"]],
                }
            )
        ]
        path, authenticated, request = calls[0]
        assert path == "/service" + (
            "/v4/chat/completions" if factory is ZhipuAI else "/v1/chat/completions"
        )
        assert (
            authenticated
            and request["model"] == model_map.get(model, model)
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
                "web_search": {"enable": True, "search_result": True, "max_uses": 2},
            }
        if factory in (AlibabaAI, MiniMaxAI):
            assert request["messages"][0]["content"][0]["cache_control"] == {
                "type": "ephemeral"
            }
        if factory is AlibabaAI:
            assert len(request["tools"]) == 1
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
            assert "stop" not in request
        assert [event["type"] for event in events] == (
            [
                "keep_alive",
                "thinking",
                "text",
                "keep_alive" if factory is DeepSeekAI else "usage",
                "done",
            ]
            if stream
            else ["text", "done"]
        )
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
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_VENDOR_AI_JS_DIR")
    if node and fixture and Path(fixture, factory.name, "dist/index.js").is_file():
        expected_calls = list(calls)
        calls.clear()
        original = await _original_vendor_chat(
            node, Path(fixture, factory.name), origin + "/service", key, model_map, params
        )
        assert calls == expected_calls
        # Heartbeats depend on transport chunking. Metering is compared on the final event.
        transport_events = {"keep_alive", "usage"}
        if not stream:
            # Python carries request attribution for completed HTTP replies.
            events[-1] = {name: value for name, value in events[-1].items() if name != "provider"}
        assert [e for e in original if e["type"] not in transport_events] == [
            e for e in events if e["type"] not in transport_events
        ]


async def _original_vendor_chat(node, fixture, origin, key, model_map, params, vendor_origin=None):
    script = r"""
        import { readFileSync } from 'node:fs';
        import { createProvider } from './dist/index.js';
        const { origin, key, modelMap, params, vendorOrigin } = JSON.parse(readFileSync(0, 'utf8'));
        if (vendorOrigin) {
          const nativeFetch = globalThis.fetch;
          globalThis.fetch = (url, init) => {
            const endpoint = new URL(url);
            if (endpoint.origin !== vendorOrigin) throw Error('Unexpected original model host');
            return nativeFetch(origin + endpoint.pathname, init);
          };
        }
        const provider = createProvider({ apiKey: key, baseUrl: vendorOrigin ?? origin, modelMap });
        const tools = params.tools.map(tool => ({...tool, execute() { throw Error('Unexpected tool execution'); }}));
        const events = [];
        for await (const event of provider.chat({...params, tools})) events.push(event);
        process.stdout.write(JSON.stringify(events) + '\n');
    """
    result = await to_thread(
        subprocess.run,
        [node, "--input-type=module", "-e", script],
        cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath), "NO_PROXY": "127.0.0.1"},
        input=json.dumps({
            "origin": origin, "key": key, "modelMap": model_map,
            "params": params, "vendorOrigin": vendor_origin,
        }),
        capture_output=True,
        timeout=20,
        text=True,
    )
    assert result.returncode == 0, "The original model chat fixture did not complete"
    assert key not in result.stdout + result.stderr
    return json.loads(result.stdout.splitlines()[-1])


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("factory", [XaiAI, MiniMaxAI, MoonshotAI])
async def test_hosted_vendor_responses_wire_replay_and_attribution(
    factory, stream, vendor_receiver, monkeypatch
):
    origin, key, calls = vendor_receiver
    official = factory(api_key=key)
    custom = factory(api_key=key, base_url=f"{factory.default_base}.example.test")
    try:
        assert official._supports_responses()
        assert not custom._supports_responses()
    finally:
        await official.close()
        await custom.close()
    monkeypatch.setattr(HostedChatWithResponses, "_supports_responses", lambda self: True)
    provider = factory(api_key=key, base_url=origin)
    params = {
        "messages": [{"role": "user", "content": "Fixture"}],
        "requestId": "fixture-request",
        "endUserId": "fixture-user",
        "stream": stream,
        "system": "Fixture instructions",
        "temperature": 0.2,
        "maxTokens": 256,
        "thinking": {"type": "enabled", "effort": "high", "budgetTokens": 40},
        "tools": [{"name": "lookup", "description": "Fixture lookup", "parameters": {"type": "object"}}],
        "serverTools": [{"type": "web_search", "name": "search"}],
        "toolChoice": "required",
        "extraBody": {"fixtureVendor": factory.name, "metadata": {"session": "fixture"}},
    }
    try:
        events = [event async for event in provider.chat(params)]
        assert calls[0][:2] == ("/v1/responses", True)
        choice = calls[0][2].get("tool_choice")
        assert choice == (None if factory is MoonshotAI else "required")
        assert ("temperature" in calls[0][2]) is (factory is XaiAI)
        if factory is MiniMaxAI:
            assert calls[0][2]["metadata"] == {
                "session": "fixture", "mol_request_id": "fixture-request",
            }
        tool = next(event for event in events if event["type"] == "tool_use")
        assert ("signature" in tool) is (factory is not MiniMaxAI)
        assert events[-1]["usage"]["webSearchRequests"] == (3 if factory is XaiAI else 1)
        follow_up = dict(params, messages=[
            {"role": "assistant", "content": [tool]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tool["id"], "content": "Found"}]},
        ])
        requests = []
        for follow, matches in [(follow_up, True), ({**follow_up, "model": "other-fixture-model"}, False)]:
            [event async for event in provider.chat(follow)]
            requests.append(calls[-1])
            expected_types = ["function_call", "function_call_output"]
            if factory is not MiniMaxAI:
                expected_types.insert(0, "web_search_call")
                if matches:
                    expected_types.insert(0, "reasoning")
            assert [item["type"] for item in calls[-1][2]["input"]] == expected_types
        if stream:
            foreign = dict(params, extraBody={**params["extraBody"], "fixtureForeign": True})
            rejected = [event async for event in provider.chat(foreign)]
            assert [event["type"] for event in rejected] == ["error"]
        node = shutil.which("node")
        fixture = os.getenv("MOLECULE_TEST_VENDOR_AI_JS_DIR")
        if node and fixture and Path(fixture, factory.name, "dist/index.js").is_file():
            expected_call = calls[0]
            calls.clear()
            original = await _original_vendor_chat(
                node, Path(fixture, factory.name), origin, key, {}, params, factory.default_base
            )
            assert calls == [expected_call]
            assert _completed_events(original) == _completed_events(events)
            calls.clear()
            for follow in [follow_up, {**follow_up, "model": "other-fixture-model"}]:
                await _original_vendor_chat(
                    node, Path(fixture, factory.name), origin, key, {}, follow, factory.default_base
                )
            assert calls == requests
            if stream:
                blocked = await _original_vendor_chat(
                    node, Path(fixture, factory.name), origin, key, {}, foreign, factory.default_base
                )
                assert _completed_events(blocked) == _completed_events(rejected)
    finally:
        await provider.close()


@pytest.mark.parametrize("search", [False, True])
@pytest.mark.parametrize(
    ("model", "effort", "sent"),
    [
        ("kimi-k3.2-flash", "low", "low"),
        ("kimi-k3.2-flash", "medium", "medium"),
        ("kimi-k3.2-flash", "high", "high"),
        ("kimi-k3.2-flash", "xhigh", "xhigh"),
        ("kimi-k3.2-flash", "max", "max"),
        ("kimi-k3.1-pro", "medium", None),
        ("kimi-k3.1-pro-highspeed", "xhigh", None),
        ("kimi-k3", "medium", None),
    ],
)
async def test_moonshot_k3_effort_levels(model, effort, sent, search, vendor_receiver, monkeypatch):
    """Only a level the Kimi K3 model documents is sent, on both transports.

    kimi-k3.2-flash adds medium and xhigh to the three levels of the other K3 ids.
    Moonshot answers an undocumented level with 200 and ignores it, so the turn
    would run at the upstream default, max, instead of the one the caller picked.
    The allow-list is read from the CATALOG id although the wire carries the
    mapped one.
    """
    origin, key, calls = vendor_receiver
    # The receiver is not an official host; route the search turn to /v1/responses anyway.
    monkeypatch.setattr(HostedChatWithResponses, "_supports_responses", lambda self: True)
    provider = MoonshotAI(api_key=key, base_url=origin, model_map={model: "remote-model"})
    params = {
        "model": model,
        "stream": True,
        "maxTokens": 64,
        "requestId": "effort-levels",
        "messages": [{"role": "user", "content": "Fixture"}],
        "thinking": {"type": "enabled", "budgetTokens": 8_000, "effort": effort},
        "tools": [
            {"name": "lookup", "description": "Fixture", "parameters": {"type": "object"}, "execute": _noop}
        ],
    }
    if search:
        params["serverTools"] = [{"type": "web_search", "name": "search"}]
    try:
        [event async for event in provider.chat(params)]
    finally:
        await provider.close()
    path, authenticated, body = calls[0]
    assert authenticated and body["model"] == "remote-model"
    if search:
        assert path == "/v1/responses"
        assert body.get("reasoning") == (None if sent is None else {"effort": sent})
    else:
        assert path == "/v1/chat/completions"
        assert body.get("reasoning_effort") == sent


@pytest.mark.parametrize("stream", [True, False])
async def test_moonshot_responses_input_sends_text_as_parts(stream, vendor_receiver, monkeypatch):
    """Moonshot's Responses input carries every text as content parts, and no empty text.

    The vendor's server-side web_search runs only for the parts form: probed live
    2026-12-28, an item with a bare ``content`` string never searched while the
    parts form always did. Empty text is dropped because the endpoint refuses it
    with 400.
    """
    origin, key, calls = vendor_receiver
    monkeypatch.setattr(HostedChatWithResponses, "_supports_responses", lambda self: True)
    provider = MoonshotAI(api_key=key, base_url=origin)
    params = {
        "model": "kimi-k3.2-flash",
        "stream": stream,
        "maxTokens": 64,
        "requestId": "parts-input",
        "system": "Fixture instructions",
        "messages": [
            {"role": "system", "content": "Answer briefly."},
            {"role": "user", "content": ""},
            {"role": "user", "content": "First question"},
            {"role": "assistant", "content": "First answer"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": ""},
                    {"type": "text", "text": "Second question"},
                ],
            },
            {"role": "assistant", "content": [{"type": "text", "text": ""}]},
        ],
        "tools": [
            {"name": "lookup", "description": "Fixture", "parameters": {"type": "object"}, "execute": _noop}
        ],
        "serverTools": [{"type": "web_search", "name": "search"}],
    }
    try:
        [event async for event in provider.chat(params)]
    finally:
        await provider.close()
    assert calls[0][0] == "/v1/responses"
    assert calls[0][2]["instructions"] == "Fixture instructions"
    assert calls[0][2]["input"] == [
        {"role": "system", "content": [{"type": "input_text", "text": "Answer briefly."}]},
        {"role": "user", "content": [{"type": "input_text", "text": "First question"}]},
        {"role": "assistant", "content": [{"type": "output_text", "text": "First answer"}]},
        {"role": "user", "content": [{"type": "input_text", "text": "Second question"}]},
    ]


def _completed_events(events):
    return [
        {key: value for key, value in event.items() if key != "provider"}
        for event in events
        if event["type"] not in {"keep_alive", "usage"}
    ]


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize(
    ("details", "written"),
    [
        ({"cache_creation_input_tokens": 3, "cache_write_tokens": 3}, 3),
        ({"cache_write_tokens": 4}, 4),
        ({"cache_creation_input_tokens": 0, "cache_write_tokens": 4}, 0),
        ({"cache_creation_input_tokens": 20}, 20),
    ],
)
async def test_alibaba_explicit_cache_is_metered_once(
    vendor_receiver, stream, details, written
):
    origin, key, _ = vendor_receiver
    provider = AlibabaAI(api_key=key, base_url=origin)
    try:
        events = [
            event
            async for event in provider.chat(
                {
                    "stream": stream,
                    "messages": [{"role": "user", "content": "Fixture"}],
                    "extraBody": {
                        "fixture": "alibaba-explicit-cache",
                        "fixtureUsage": details,
                    },
                }
            )
        ]
        usage = events[-1]["usage"]
        assert usage["inputTokens"] == max(0, 8 - written)
        assert usage["outputTokens"] == 4 and usage["cacheReadInputTokens"] == 2
        assert usage.get("cacheCreationInputTokens", 0) == written
    finally:
        await provider.close()


@pytest.mark.parametrize("stream", [True, False])
async def test_alibaba_model_studio_tools_use_responses_and_replay(
    vendor_receiver, monkeypatch, stream
):
    origin, key, calls = vendor_receiver
    monkeypatch.setattr(
        "molecule_api.bonds.vendor_ai._is_alibaba_native_host", lambda _: True
    )
    provider = AlibabaAI(
        api_key=key, base_url=origin, model_map={"canonical": "remote"}
    )
    params = {
        "stream": stream,
        "model": "canonical",
        "endUserId": "fixture-identity",
        "system": "Fixture instructions",
        "messages": [{"role": "user", "content": "Use search and lookup."}],
        "serverTools": [{"type": "web_search", "name": "search"}],
        "tools": [
            {
                "name": "lookup",
                "description": "Fixture",
                "parameters": {},
                "execute": _noop,
            }
        ],
        "toolChoice": {"type": "tool", "name": "lookup"},
    }
    try:
        answer = [event async for event in provider.chat(params)]
        path, authenticated, request = calls[-1]
        assert path == "/v1/responses" and authenticated
        assert request["model"] == "remote" and request["user"] == "fixture-identity"
        assert (
            request["instructions"] == "Fixture instructions"
            and request["store"] is False
        )
        assert request["tools"][-1] == {"type": "web_search"}
        assert request["tool_choice"] == {"type": "function", "name": "lookup"}
        assert ("stream" in request) is stream
        assert "include" not in request and "previous_response_id" not in request
        assert {"type": "thinking", "content": "Fixture reasoning"} in answer
        assert answer[-1]["usage"] == {
            "inputTokens": 7,
            "outputTokens": 4,
            "cacheReadInputTokens": 2,
            "cacheCreationInputTokens": 3,
            "webSearchRequests": 2,
        }
        call = next(event for event in answer if event["type"] == "tool_use")
        assert call["signature"].startswith("alibaba-responses-items:v1:")
        for model, expected in (
            ("canonical", ["reasoning", "web_search_call"]),
            ("other", ["web_search_call"]),
        ):
            followup = {
                **params,
                "model": model,
                "messages": [
                    {"role": "assistant", "content": [call]},
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": call["id"],
                                "content": "Found",
                            },
                        ],
                    },
                ],
            }
            assert [event async for event in provider.chat(followup)][-1][
                "type"
            ] == "done"
            assert [item["type"] for item in calls[-1][2]["input"]] == [
                *expected,
                "function_call",
                "function_call_output",
            ]
    finally:
        await provider.close()


def test_alibaba_native_hosts_reject_lookalike_domains():
    from molecule_api.bonds.vendor_ai import _is_alibaba_native_host

    assert _is_alibaba_native_host("https://dashscope-us.aliyuncs.com./compatible-mode")
    assert _is_alibaba_native_host(
        "https://workspace.us.maas.aliyuncs.com/compatible-mode"
    )
    assert not _is_alibaba_native_host("https://dashscope-us.aliyuncs.com.invalid")
    assert not _is_alibaba_native_host("http://127.0.0.1:8080/service")


async def test_alibaba_wire_and_metering_match_the_typescript_source(
    vendor_receiver, monkeypatch
):
    oracle = os.getenv("MOLECULE_TEST_ALIBABA_JS_DIR")
    if not oracle:
        pytest.skip("Pinned Alibaba TypeScript dependencies are unavailable")
    source = Path(__file__).resolve().parents[2] / "packages/api/bonds/ai/alibaba/src"
    origin, key, calls = vendor_receiver
    monkeypatch.setattr(
        "molecule_api.bonds.vendor_ai._is_alibaba_native_host", lambda _: True
    )
    provider = AlibabaAI(api_key=key, base_url=origin)
    scenarios = [
        {
            "stream": stream,
            "messages": [{"role": "user", "content": "Fixture"}],
            **(
                {"serverTools": [{"type": "web_search", "name": "search"}]}
                if responses
                else {
                    "extraBody": {
                        "fixture": "alibaba-explicit-cache",
                        "fixtureUsage": {
                            "cache_creation_input_tokens": 3,
                            "cache_write_tokens": 3,
                        },
                    }
                }
            ),
        }
        for responses in (False, True)
        for stream in (False, True)
    ]
    try:
        local = [
            [event async for event in provider.chat(params)][-1]["usage"]
            for params in scenarios
        ]
    finally:
        await provider.close()
    local_requests = list(calls)
    calls.clear()
    with TemporaryDirectory(dir=oracle) as temporary:
        target = Path(temporary)
        for name in ("provider", "responses", "secrets", "utilities"):
            shutil.copyfile(source / f"{name}.ts", target / f"{name}.ts")
        result = await to_thread(
            subprocess.run,
            [
                "node",
                "--experimental-transform-types",
                "--input-type=module",
                "-e",
                """
                import { readFileSync } from 'node:fs';
                import { registerHooks } from 'node:module';
                import { pathToFileURL } from 'node:url';
                const { origin, apiKey, scenarios } = JSON.parse(readFileSync(0, 'utf8'));
                registerHooks({ resolve(specifier, context, next) {
                  return next(specifier.startsWith('./') && specifier.endsWith('.js') &&
                    context.parentURL?.startsWith(pathToFileURL(process.cwd() + '/').href)
                    ? specifier.slice(0, -3) + '.ts' : specifier, context);
                }});
                const { createProvider } = await import(pathToFileURL(process.cwd() + '/provider.ts'));
                const nativeFetch = globalThis.fetch;
                globalThis.fetch = (url, config) => nativeFetch(origin + new URL(url).pathname, config);
                const provider = createProvider({ apiKey, baseUrl: 'https://dashscope-us.aliyuncs.com' });
                const result = [];
                for (const params of scenarios) {
                  for await (const event of provider.chat(params)) {
                    if (event.type === 'done') result.push(event.usage);
                  }
                }
                console.log(JSON.stringify(result));
                """,
            ],
            cwd=target,
            input=json.dumps({"origin": origin, "apiKey": key, "scenarios": scenarios}),
            check=True,
            capture_output=True,
            timeout=20,
            text=True,
        )
    assert local == json.loads(result.stdout.splitlines()[-1])
    assert local_requests == calls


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
    content_received = Event()

    async def collect():
        events = []
        async for event in provider.chat(
            {
                "messages": [],
                "signal": signal,
                "extraBody": {"fixture": f"cancel-{scenario}"},
            }
        ):
            events.append(event)
            if event["type"] == "text":
                content_received.set()
        return events

    pending = create_task(collect())
    try:
        async with timeout(4):
            while not calls:
                await async_sleep(0.005)
            if scenario == "after-content":
                await content_received.wait()
            signal.set()
            events = await pending
        assert len(calls) == 1 and stalls == []
        assert events[-1] == {
            "type": "error",
            "message": "The model request was cancelled.",
        }
    finally:
        pending.cancel()
        await gather(pending, return_exceptions=True)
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
