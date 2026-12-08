"""OpenAI Responses API requests and stream events."""

import json
from collections.abc import Callable, Iterator, Mapping, Sequence
from typing import Literal

from molecule_api.ai import (
    ChatEvent,
    ChatMessage,
    ChatParams,
    ProviderResponseMeta,
    TokenUsage,
    ToolUse,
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

_REPLAY_PREFIX = "openai-responses-items:v1:"
_REPLAY_ITEMS = ("reasoning", "web_search_call")
type ResponseUsage = Callable[[Mapping[str, object], int], TokenUsage]


def _replayed(
    signature: str | None, model: str, replay_prefix: str | None
) -> list[Mapping[str, object]]:
    if (
        replay_prefix is None
        or not signature
        or not signature.startswith(replay_prefix)
        or len(signature) > 1_000_000
    ):
        return []
    try:
        envelope = object_fields(json.loads(signature[len(replay_prefix) :]))
    except (ValueError, RecursionError):
        return []
    same_model = envelope.get("model") == model
    return [
        item
        for item in objects(envelope.get("items"))
        if item.get("type") == "web_search_call"
        or (same_model and item.get("type") == "reasoning")
    ]


def responses_input(
    messages: Sequence[ChatMessage], model: str, replay_prefix: str | None = _REPLAY_PREFIX
) -> list[Mapping[str, object]]:
    output: list[Mapping[str, object]] = []
    for message in messages:
        role, content = message["role"], message["content"]
        if isinstance(content, str):
            output.append({"role": role, "content": content})
            continue
        parts: list[dict[str, object]] = []
        text_type = "output_text" if role == "assistant" else "input_text"
        for item in content:
            if item["type"] in ("tool_use", "tool_result") and parts:
                output.append({"role": role, "content": parts})
                parts = []
            match item["type"]:
                case "tool_use":
                    output.extend(
                        _replayed(item.get("signature"), model, replay_prefix)
                    )
                    output.append(
                        {
                            "type": "function_call",
                            "call_id": item["id"],
                            "name": item["name"],
                            "arguments": _json(
                                item["input"] if item["input"] is not None else {}
                            ),
                        }
                    )
                case "tool_result":
                    value = item["content"]
                    output.append(
                        {
                            "type": "function_call_output",
                            "call_id": item["tool_use_id"],
                            "output": value if isinstance(value, str) else _json(value),
                        }
                    )
                case "text":
                    parts.append({"type": text_type, "text": item["text"]})
                case _:
                    if item["type"] == "image":
                        parts.append(
                            {
                                "type": "input_image",
                                "image_url": f"data:{item['mediaType']};base64,{item['data']}",
                            }
                        )
                    else:
                        attachment = _media(item)
                        parts.append({"type": text_type, "text": attachment["text"]})
        if parts:
            output.append({"role": role, "content": parts})
    return output


def responses_body(
    params: ChatParams,
    model: str,
    max_tokens: int,
    *,
    stream: bool,
    replay_prefix: str | None = _REPLAY_PREFIX,
) -> dict[str, object]:
    body = dict(params.get("extraBody", {}))
    for key in (
        "tools",
        "tool_choice",
        "messages",
        "max_tokens",
        "stream_options",
        "max_completion_tokens",
    ):
        body.pop(key, None)
    body.update(
        model=model,
        input=responses_input(params["messages"], model, replay_prefix),
        max_output_tokens=max_tokens,
        stream=stream,
        store=False,
        include=["reasoning.encrypted_content"],
    )
    if params.get("endUserId"):
        body["safety_identifier"] = params["endUserId"]
    if params.get("system"):
        body["instructions"] = params["system"]
    if "temperature" in params:
        body["temperature"] = params["temperature"]
    if params.get("thinking", {}).get("effort"):
        body["reasoning"] = {"effort": params["thinking"]["effort"]}
    tools: list[Mapping[str, object]] = [
        {
            "type": "function",
            "name": tool["name"],
            "description": tool["description"],
            "parameters": tool["parameters"],
            "strict": False,
        }
        for tool in params.get("tools", ())
    ]
    tools.extend(
        {key: value for key, value in tool.items() if key != "name"}
        for tool in params.get("serverTools", ())
    )
    if tools:
        body["tools"] = tools
        choice = params.get("toolChoice")
        if choice == "required":
            body["tool_choice"] = "required"
        elif isinstance(choice, Mapping):
            body["tool_choice"] = {"type": "function", "name": choice["name"]}
    return body


def responses_usage(value: Mapping[str, object], searches: int = 0) -> TokenUsage:
    input_details = object_fields(value.get("input_tokens_details"))
    cached = _count(input_details.get("cached_tokens"))
    written = _count(input_details.get("cache_write_tokens"))
    result: TokenUsage = {
        "inputTokens": max(0, _count(value.get("input_tokens")) - cached - written),
        "outputTokens": _count(value.get("output_tokens")),
        "cacheReadInputTokens": cached,
    }
    reasoning = object_fields(value.get("output_tokens_details")).get(
        "reasoning_tokens"
    )
    if type(reasoning) is int:
        result["reasoningOutputTokens"] = _count(reasoning)
    if written:
        result["cacheCreationInputTokens"] = written
    if searches:
        result["webSearchRequests"] = searches
    return result


class _Replay:
    def __init__(self, model: str, prefix: str | None) -> None:
        self._model = model
        self._prefix = prefix
        self._items: list[Mapping[str, object]] = []

    def add(self, item: Mapping[str, object]) -> None:
        if self._prefix is not None and item.get("type") in _REPLAY_ITEMS:
            self._items.append(item)

    def tool(self, item: Mapping[str, object]) -> ToolUse:
        call: ToolUse = {
            "type": "tool_use",
            "id": str(item.get("call_id") or ""),
            "name": str(item.get("name") or ""),
            "input": tool_input(item.get("arguments")),
        }
        if self._prefix is not None and self._items:
            call["signature"] = self._prefix + _json(
                {"model": self._model, "items": self._items}
            )
            self._items.clear()
        return call


def _default_response_usage(data: Mapping[str, object], searches: int) -> TokenUsage:
    return responses_usage(object_fields(data.get("usage")), searches)


def nonstream_responses(
    data: Mapping[str, object],
    metadata: ProviderResponseMeta,
    model: str,
    *,
    usage: ResponseUsage = _default_response_usage,
    replay_prefix: str | None = _REPLAY_PREFIX,
    provider_name: str = "OpenAI",
    reasoning_format: Literal["summary", "content", "none"] = "summary",
) -> Iterator[ChatEvent]:
    update_meta(metadata, data)
    replay = _Replay(model, replay_prefix)
    searches = 0
    if data.get("status") == "failed" or data.get("error"):
        yield {
            "type": "error",
            "message": f"{provider_name} returned a failed response.",
            "errorKey": "ai.error.apiError",
        }
        return
    for item in objects(data.get("output")):
        kind = item.get("type")
        if kind == "web_search_call":
            searches += 1
        replay.add(item)
        if kind == "message":
            for part in objects(item.get("content")):
                text = part.get("text")
                if part.get("type") == "output_text" and isinstance(text, str) and text:
                    yield {"type": "text", "content": text}
        elif kind == "function_call":
            yield replay.tool(item)
        elif kind == "reasoning" and reasoning_format != "none":
            parts = item.get(reasoning_format)
            part_type = "reasoning_text" if reasoning_format == "content" else "summary_text"
            for part in objects(parts):
                text = part.get("text")
                if (
                    part.get("type") == part_type
                    and isinstance(text, str)
                    and text
                ):
                    yield {"type": "thinking", "content": text}
    yield {
        "type": "done",
        "usage": usage(data, searches),
        "provider": metadata.copy(),
    }


class ResponsesStream:
    def __init__(
        self,
        metadata: ProviderResponseMeta,
        model: str,
        *,
        usage: ResponseUsage = _default_response_usage,
        replay_prefix: str | None = _REPLAY_PREFIX,
        provider_name: str = "OpenAI",
    ) -> None:
        self._metadata = metadata
        self._parse_usage = usage
        self._usage = usage({}, 0)
        self._replay = _Replay(model, replay_prefix)
        self._provider_name = provider_name
        self._tools: dict[str, str] = {}
        self._searches: set[str] = set()
        self.complete = False

    def events(self, packet: Mapping[str, object]) -> Iterator[ChatEvent]:
        envelope = object_fields(packet.get("response"))
        update_meta(self._metadata, envelope)
        item = object_fields(packet.get("item"))
        kind = packet.get("type")
        output_id = str(item.get("id") or packet.get("output_index") or "")
        if kind in (
            "response.output_text.delta",
            "response.reasoning_text.delta",
            "response.reasoning_summary_text.delta",
        ):
            delta = packet.get("delta")
            if isinstance(delta, str) and delta:
                event_type = (
                    "text" if kind == "response.output_text.delta" else "thinking"
                )
                yield {"type": event_type, "content": delta}
        elif kind in ("response.output_item.added", "response.output_item.done"):
            item_type = item.get("type")
            if item_type == "web_search_call" and output_id not in self._searches:
                self._searches.add(output_id)
                yield {
                    "type": "usage",
                    "usage": self._parse_usage({}, len(self._searches)),
                }
            if kind == "response.output_item.done":
                if item_type == "function_call":
                    self._tools.pop(output_id, None)
                    yield self._replay.tool(item)
                else:
                    self._replay.add(item)
            elif item_type == "function_call":
                call_id, name = (
                    str(item.get("call_id") or ""),
                    str(item.get("name") or ""),
                )
                if call_id and name:
                    self._tools[output_id] = call_id
                    yield {"type": "tool_use_start", "id": call_id, "name": name}
        elif kind == "response.function_call_arguments.delta":
            pending_id = self._tools.get(str(packet.get("item_id") or ""))
            delta = packet.get("delta")
            if pending_id and isinstance(delta, str) and delta:
                yield {
                    "type": "tool_input_delta",
                    "id": pending_id,
                    "chars": len(delta.encode("utf-16-le", errors="surrogatepass"))
                    // 2,
                    "text": delta,
                }
        elif kind in ("response.completed", "response.incomplete"):
            searches = sum(
                item.get("type") == "web_search_call"
                for item in objects(envelope.get("output"))
            )
            self._usage = self._parse_usage(
                envelope, max(searches, len(self._searches))
            )
            self.complete = True
        elif kind in ("response.failed", "error"):
            yield {
                "type": "error",
                "message": f"{self._provider_name} reported a streaming error.",
                "errorKey": "ai.error.apiError",
            }

    def finish(self) -> Iterator[ChatEvent]:
        yield {
            "type": "done",
            "usage": self._usage.copy(),
            "provider": self._metadata.copy(),
        }
