"""Anthropic Messages API with streaming tools, cached usage, and thinking."""

import os
import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field

import httpx

from molecule_api.ai import (
    AiRateLimitCallback,
    ChatEvent,
    ChatMessage,
    ChatParams,
    ProviderResponseMeta,
    TokenUsage,
)
from molecule_api.bonds.chat_completions import (
    _count,
    _json,
    _media,
    object_fields,
    objects,
    tool_input,
    update_meta,
)
from molecule_api.bonds.openai_compatible import ChatHttp, StreamState
from molecule_api.secrets import SecretDefinition

_UNSAFE_ID = re.compile(r"[^a-zA-Z0-9_-]")


def anthropic_tool_id(value: str) -> str:
    if value and _UNSAFE_ID.search(value) is None:
        return value
    data = value.encode("utf-16-le", errors="surrogatepass")
    digest = 0x811C9DC5
    prefix = []
    for offset in range(0, len(data), 2):
        unit = int.from_bytes(data[offset : offset + 2], "little")
        digest = ((digest ^ unit) * 0x01000193) & 0xFFFFFFFF
        prefix.append(_UNSAFE_ID.sub("_", chr(unit)))
    return f"{''.join(prefix)}_{digest:08x}"


def anthropic_messages(messages: Sequence[ChatMessage]) -> list[dict[str, object]]:
    formatted: list[dict[str, object]] = []
    for message in messages:
        role, content = message["role"], message["content"]
        if role == "system":
            continue
        if isinstance(content, str):
            formatted.append({"role": role, "content": content})
            continue
        parts: list[dict[str, object]] = []
        for block in content:
            match block["type"]:
                case "tool_use":
                    parts.append(
                        {
                            "type": "tool_use",
                            "id": anthropic_tool_id(block["id"]),
                            "name": block["name"],
                            "input": block["input"]
                            if block["input"] is not None
                            else {},
                        }
                    )
                case "tool_result":
                    value = block["content"]
                    parts.append(
                        {
                            "type": "tool_result",
                            "tool_use_id": anthropic_tool_id(block["tool_use_id"]),
                            "content": value
                            if isinstance(value, str)
                            else _json(value),
                        }
                    )
                case "text":
                    parts.append({"type": "text", "text": block["text"]})
                case _:
                    if block["type"] in ("image", "document"):
                        parts.append(
                            {
                                "type": block["type"],
                                "source": {
                                    "type": "base64",
                                    "media_type": block["mediaType"],
                                    "data": block["data"],
                                },
                            }
                        )
                    else:
                        parts.append(_media(block))
        formatted.append({"role": role, "content": parts})
    return formatted


def anthropic_body(
    params: ChatParams, model: str, max_tokens: int, *, stream: bool
) -> dict[str, object]:
    body = dict(params.get("extraBody", {}))
    for key in (
        "tools",
        "tool_choice",
        "system",
        "thinking",
        "output_config",
        "metadata",
        "cache_control",
    ):
        body.pop(key, None)
    body.update(
        model=model,
        max_tokens=max_tokens,
        messages=anthropic_messages(params["messages"]),
        stream=stream,
    )
    cache = params.get("cacheControl")
    if cache:
        body["cache_control"] = cache
    if params.get("system"):
        system = params["system"]
        body["system"] = (
            [{"type": "text", "text": system, "cache_control": cache}]
            if cache
            else system
        )
    tools: list[dict[str, object]] = [
        {
            "name": tool["name"],
            "description": tool["description"],
            "input_schema": tool["parameters"],
        }
        for tool in params.get("tools", ())
    ]
    tools.extend(dict(tool) for tool in params.get("serverTools", ()))
    if tools:
        if cache:
            tools[-1]["cache_control"] = cache
        body["tools"] = tools
        choice = params.get("toolChoice")
        if choice == "required":
            body["tool_choice"] = {"type": "any"}
        elif isinstance(choice, Mapping):
            body["tool_choice"] = {"type": "tool", "name": choice["name"]}
    if params.get("endUserId"):
        body["metadata"] = {"user_id": params["endUserId"]}
    if params.get("speed") == "fast":
        body["speed"] = "fast"
    thinking = params.get("thinking")
    if thinking:
        body.pop("temperature", None)
        if thinking.get("effort"):
            body["thinking"] = {"type": "adaptive"}
            body["output_config"] = {"effort": thinking["effort"]}
        else:
            body["thinking"] = {
                "type": "enabled",
                "budget_tokens": thinking["budgetTokens"],
            }
    elif "temperature" in params:
        body["temperature"] = params["temperature"]
    return body


def anthropic_usage(usage: Mapping[str, object]) -> TokenUsage:
    result: TokenUsage = {
        "inputTokens": _count(usage.get("input_tokens")),
        "outputTokens": _count(usage.get("output_tokens")),
    }
    if "cache_read_input_tokens" in usage:
        result["cacheReadInputTokens"] = _count(usage["cache_read_input_tokens"])
    if "cache_creation_input_tokens" in usage:
        result["cacheCreationInputTokens"] = _count(
            usage["cache_creation_input_tokens"]
        )
    searches = _count(
        object_fields(usage.get("server_tool_use")).get("web_search_requests")
    )
    if searches:
        result["webSearchRequests"] = searches
    speed = usage.get("speed", usage.get("service_tier"))
    if speed in ("fast", "standard"):
        result["speed"] = speed
    return result


def _content(block: Mapping[str, object]) -> Iterator[ChatEvent]:
    if (
        block.get("type") == "text"
        and isinstance(text := block.get("text"), str)
        and text
    ):
        yield {"type": "text", "content": text}
    elif (
        block.get("type") == "thinking"
        and isinstance(thinking := block.get("thinking"), str)
        and thinking
    ):
        yield {"type": "thinking", "content": thinking}
    elif block.get("type") == "tool_use":
        call_id, name = block.get("id"), block.get("name")
        if isinstance(call_id, str) and isinstance(name, str):
            yield {
                "type": "tool_use",
                "id": call_id,
                "name": name,
                "input": block.get("input", {}),
            }


@dataclass
class _PendingTool:
    id: str
    name: str
    input: object
    chunks: list[str] = field(default_factory=list)


class _AnthropicStream:
    def __init__(self, meta: ProviderResponseMeta) -> None:
        self._meta = meta
        self._usage: dict[str, object] = {}
        self._calls: dict[int, _PendingTool] = {}
        self.complete = False

    def _start(self, position: int, block: Mapping[str, object]) -> Iterator[ChatEvent]:
        if block.get("type") == "tool_use":
            call_id, name = block.get("id"), block.get("name")
            if isinstance(call_id, str) and isinstance(name, str):
                self._calls[position] = _PendingTool(
                    call_id, name, block.get("input", {})
                )
                yield {"type": "tool_use_start", "id": call_id, "name": name}
        else:
            yield from _content(block)

    def _delta(self, position: int, delta: Mapping[str, object]) -> Iterator[ChatEvent]:
        kind = delta.get("type")
        if kind == "text_delta" and isinstance(text := delta.get("text"), str) and text:
            yield {"type": "text", "content": text}
        elif (
            kind == "thinking_delta"
            and isinstance(thinking := delta.get("thinking"), str)
            and thinking
        ):
            yield {"type": "thinking", "content": thinking}
        elif (
            kind == "input_json_delta"
            and isinstance(chunk := delta.get("partial_json"), str)
            and chunk
        ):
            call = self._calls.get(position)
            if call is not None:
                call.chunks.append(chunk)
                yield {
                    "type": "tool_input_delta",
                    "id": call.id,
                    "chars": len(chunk.encode("utf-16-le", errors="surrogatepass"))
                    // 2,
                    "text": chunk,
                }

    def _merge_usage(self, data: object) -> Iterator[ChatEvent]:
        fields = object_fields(data)
        if fields:
            self._usage.update(fields)
            yield {"type": "usage", "usage": anthropic_usage(self._usage)}

    def events(self, packet: Mapping[str, object]) -> Iterator[ChatEvent]:
        event_type = packet.get("type")
        position = _count(packet.get("index"))
        if event_type == "message_start":
            message = object_fields(packet.get("message"))
            update_meta(self._meta, message)
            yield from self._merge_usage(message.get("usage"))
        elif event_type == "content_block_start":
            yield from self._start(position, object_fields(packet.get("content_block")))
        elif event_type == "content_block_delta":
            yield from self._delta(position, object_fields(packet.get("delta")))
        elif event_type == "content_block_stop":
            call = self._calls.pop(position, None)
            if call is not None:
                yield {
                    "type": "tool_use",
                    "id": call.id,
                    "name": call.name,
                    "input": tool_input("".join(call.chunks))
                    if call.chunks
                    else call.input,
                }
        elif event_type == "message_delta":
            yield from self._merge_usage(packet.get("usage"))
        elif event_type == "message_stop":
            self.complete = True
        elif event_type == "error":
            yield {
                "type": "error",
                "message": "Anthropic reported a streaming error.",
                "errorKey": "ai.error.apiError",
            }

    def finish(self) -> Iterator[ChatEvent]:
        yield {
            "type": "done",
            "usage": anthropic_usage(self._usage),
            "provider": self._meta.copy(),
        }


class AnthropicAI(ChatHttp):
    name = "anthropic"
    _key_header = "X-Api-Key"
    _key_prefix = ""
    _retry_statuses = frozenset({429, 503, 529})
    secret_definitions = (SecretDefinition("ANTHROPIC_API_KEY", "Anthropic API key."),)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        # The TypeScript bond's default (@molecule/api-ai-anthropic): the current
        # Opus in the ai-models catalog. Move both in the same change.
        default_model: str = "claude-opus-5-6",
        max_tokens: int = 4096,
        timeout_ms: float = 300_000,
        on_rate_limit: AiRateLimitCallback | None = None,
    ) -> None:
        base = (
            base_url or os.getenv("ANTHROPIC_BASE_URL") or "https://api.anthropic.com"
        ).rstrip("/")
        try:
            official = httpx.URL(base).host.rstrip(".") == "api.anthropic.com"
        except httpx.InvalidURL:
            raise ValueError("The Anthropic endpoint is invalid.") from None
        endpoint = base + ("/messages" if base.endswith("/v1") else "/v1/messages")
        super().__init__(
            api_key=api_key
            if api_key is not None
            else os.getenv("ANTHROPIC_API_KEY") or "",
            endpoint=endpoint,
            default_model=default_model,
            max_tokens=max_tokens,
            timeout_ms=timeout_ms,
            on_rate_limit=on_rate_limit,
            required_key="ANTHROPIC_API_KEY" if official else None,
        )
        self._explicit_terminal = True

    def _headers(
        self, params: ChatParams, request_id: str, stream: bool
    ) -> dict[str, str]:
        headers = super()._headers(params, request_id, stream)
        headers["Anthropic-Version"] = "2023-06-01"
        features = []
        if "thinking" in params and not params["thinking"].get("effort"):
            features.append("interleaved-thinking-2025-05-14")
        if params.get("speed") == "fast":
            features.append("fast-mode-2026-02-01")
        if features:
            headers["Anthropic-Beta"] = ",".join(features)
        return headers

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        return anthropic_body(
            params, model, params.get("maxTokens", self._max_tokens), stream=stream
        )

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        update_meta(metadata, packet)
        if packet.get("type") == "error":
            yield {
                "type": "error",
                "message": "Anthropic returned a failed response.",
                "errorKey": "ai.error.apiError",
            }
            return
        for block in objects(packet.get("content")):
            yield from _content(block)
        yield {
            "type": "done",
            "usage": anthropic_usage(object_fields(packet.get("usage"))),
            "provider": metadata.copy(),
        }

    def _stream_state(self, metadata: ProviderResponseMeta, model: str) -> StreamState:
        return _AnthropicStream(metadata)
