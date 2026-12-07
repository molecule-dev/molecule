"""Normalize OpenAI-compatible Chat Completions requests and replies."""

import json
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from dataclasses import dataclass, field

import httpx

from molecule_api.ai import (
    ChatEvent,
    ChatMessage,
    ChatParams,
    MediaBlock,
    ProviderResponseMeta,
    TokenUsage,
)


def object_fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def objects(value: object) -> list[Mapping[str, object]]:
    return (
        [item for item in value if isinstance(item, Mapping)]
        if isinstance(value, list)
        else []
    )


def _media(block: MediaBlock, supports_images: bool = True) -> dict[str, object]:
    if block["type"] == "image" and supports_images:
        return {
            "type": "image_url",
            "image_url": {"url": f"data:{block['mediaType']};base64,{block['data']}"},
        }
    label = block["type"].capitalize()
    return {
        "type": "text",
        "text": f"[{label} attachment ({block['mediaType']}) — not supported by this provider]",
    }


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def chat_messages(
    messages: Sequence[ChatMessage],
    system: str | None,
    *,
    preserve_reasoning: bool = False,
    cache_system: bool = False,
    supports_images: bool = True,
) -> list[dict[str, object]]:
    output: list[dict[str, object]] = []
    if system:
        contents = (
            [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}]
            if cache_system
            else system
        )
        output.append({"role": "system", "content": contents})
    for message in messages:
        role, content = message["role"], message["content"]
        reasoning = (
            {"reasoning_content": message["reasoning"]}
            if preserve_reasoning and role == "assistant" and "reasoning" in message
            else {}
        )
        if isinstance(content, str):
            output.append({"role": role, "content": content, **reasoning})
            continue
        tool_calls: list[dict[str, object]] = []
        tool_results: list[dict[str, object]] = []
        parts: list[dict[str, object]] = []
        for block in content:
            match block["type"]:
                case "tool_use":
                    tool_calls.append(
                        {
                            "id": block["id"],
                            "type": "function",
                            "function": {
                                "name": block["name"],
                                "arguments": _json(
                                    block["input"] if block["input"] is not None else {}
                                ),
                            },
                        }
                    )
                case "tool_result":
                    value = block["content"]
                    tool_results.append(
                        {
                            "role": "tool",
                            "tool_call_id": block["tool_use_id"],
                            "content": value
                            if isinstance(value, str)
                            else _json(value),
                        }
                    )
                case "text":
                    parts.append({"type": "text", "text": block["text"]})
                case _:
                    parts.append(_media(block, supports_images))
        if tool_results:
            output.extend(tool_results)
            if parts:
                output.append({"role": role, "content": parts})
        elif tool_calls:
            output.append(
                {
                    "role": "assistant",
                    "content": parts or None,
                    "tool_calls": tool_calls,
                    **reasoning,
                }
            )
        else:
            output.append(
                {
                    "role": role,
                    "content": parts[0]["text"]
                    if len(parts) == 1 and parts[0]["type"] == "text"
                    else parts,
                    **reasoning,
                }
            )
    return output


def chat_body(
    params: ChatParams,
    model: str,
    max_tokens: int,
    *,
    stream: bool,
    official: bool,
    preserve_reasoning: bool = False,
    cache_system: bool = False,
    supports_images: bool = True,
) -> dict[str, object]:
    body = dict(params.get("extraBody", {}))
    for key in (
        "tools",
        "tool_choice",
        "stream_options",
        "max_tokens",
        "max_completion_tokens",
    ):
        body.pop(key, None)
    body.update(
        model=model,
        messages=chat_messages(
            params["messages"],
            params.get("system"),
            preserve_reasoning=preserve_reasoning,
            cache_system=cache_system,
            supports_images=supports_images,
        ),
        stream=stream,
    )
    body["max_completion_tokens" if official else "max_tokens"] = max_tokens
    if params.get("endUserId"):
        body["safety_identifier" if official else "user"] = params["endUserId"]
    if "temperature" in params:
        body["temperature"] = params["temperature"]
    if params.get("thinking", {}).get("effort"):
        body["reasoning_effort"] = params["thinking"]["effort"]
    if params.get("stop"):
        body["stop"] = list(params["stop"][:4])
    if params.get("tools"):
        body["tools"] = [
            {
                "type": "function",
                "function": {
                    "name": spec["name"],
                    "description": spec["description"],
                    "parameters": spec["parameters"],
                },
            }
            for spec in params["tools"]
        ]
        choice = params.get("toolChoice")
        if choice == "required":
            body["tool_choice"] = "required"
        elif isinstance(choice, Mapping):
            body["tool_choice"] = {
                "type": "function",
                "function": {"name": choice["name"]},
            }
    if stream:
        body["stream_options"] = {"include_usage": True}
    return body


def _count(value: object) -> int:
    return value if type(value) is int and value >= 0 else 0


def chat_usage(data: Mapping[str, object]) -> TokenUsage:
    cached = _count(
        object_fields(data.get("prompt_tokens_details")).get("cached_tokens")
    )
    result: TokenUsage = {
        "inputTokens": max(0, _count(data.get("prompt_tokens")) - cached),
        "outputTokens": _count(data.get("completion_tokens")),
        "cacheReadInputTokens": cached,
    }
    reasoning = object_fields(data.get("completion_tokens_details")).get(
        "reasoning_tokens"
    )
    if type(reasoning) is int:
        result["reasoningOutputTokens"] = _count(reasoning)
    return result


def update_meta(metadata: ProviderResponseMeta, packet: Mapping[str, object]) -> None:
    response_id, model = packet.get("id"), packet.get("model")
    if isinstance(response_id, str) and response_id:
        metadata["responseId"] = response_id
    if isinstance(model, str) and model:
        metadata["model"] = model


def tool_input(value: object) -> object:
    if not isinstance(value, str):
        return value if isinstance(value, Mapping) else {}
    try:
        return json.loads(value)
    except (ValueError, RecursionError):
        return {}


def _content_events(packet: Mapping[str, object]) -> Iterator[ChatEvent]:
    reasoning = packet.get("reasoning_content", packet.get("reasoning"))
    if isinstance(reasoning, str) and reasoning:
        yield {"type": "thinking", "content": reasoning}
    content = packet.get("content")
    if isinstance(content, str) and content:
        yield {"type": "text", "content": content}


def nonstream_chat(
    packet: Mapping[str, object], metadata: ProviderResponseMeta
) -> Iterator[ChatEvent]:
    update_meta(metadata, packet)
    choices = objects(packet.get("choices"))
    if not choices:
        yield {"type": "error", "message": "The model returned no chat choices."}
        return
    message = object_fields(choices[0].get("message"))
    yield from _content_events(message)
    for call in objects(message.get("tool_calls")):
        function = object_fields(call.get("function"))
        call_id, name = call.get("id"), function.get("name")
        if isinstance(call_id, str) and isinstance(name, str):
            yield {
                "type": "tool_use",
                "id": call_id,
                "name": name,
                "input": tool_input(function.get("arguments")),
            }
    yield {
        "type": "done",
        "usage": chat_usage(object_fields(packet.get("usage"))),
        "provider": metadata.copy(),
    }


async def sse_payloads(response: httpx.Response) -> AsyncIterator[str | None]:
    """Yield SSE data and explicit upstream keep-alive comments."""
    lines: list[str] = []
    size = 0
    async for line in response.aiter_lines():
        if line.startswith(":"):
            yield None
        elif line.startswith("data:"):
            value = line[5:].removeprefix(" ")
            size += len(value)
            if size > 1_000_000:
                raise ValueError("The model stream sent an oversized event.")
            lines.append(value)
        elif not line and lines:
            yield "\n".join(lines)
            lines, size = [], 0
    if lines:
        yield "\n".join(lines)


@dataclass
class _ToolBuffer:
    id: str = ""
    name: str = ""
    parts: list[str] = field(default_factory=list)
    sent_parts: int = 0
    started: bool = False


class ChatStream:
    def __init__(self, metadata: ProviderResponseMeta) -> None:
        self._metadata = metadata
        self._usage: TokenUsage = chat_usage({})
        self._tools: dict[int, _ToolBuffer] = {}
        self.complete = False

    def _tool_event(
        self, delta: Mapping[str, object], position: int
    ) -> Iterator[ChatEvent]:
        index = delta.get("index", position)
        if type(index) is not int or index < 0:
            return
        item = self._tools.setdefault(index, _ToolBuffer())
        if isinstance(value := delta.get("id"), str) and value:
            item.id = value
        function = object_fields(delta.get("function"))
        if isinstance(name := function.get("name"), str) and name:
            item.name = name
        fragment = function.get("arguments")
        if isinstance(fragment, str) and fragment:
            item.parts.append(fragment)
        if item.id and item.name:
            if not item.started:
                item.started = True
                yield {"type": "tool_use_start", "id": item.id, "name": item.name}
            if item.sent_parts < len(item.parts):
                text = "".join(item.parts[item.sent_parts :])
                item.sent_parts = len(item.parts)
                yield {
                    "type": "tool_input_delta",
                    "id": item.id,
                    "chars": len(text.encode("utf-16-le", errors="surrogatepass")) // 2,
                    "text": text,
                }

    def events(self, packet: Mapping[str, object]) -> Iterator[ChatEvent]:
        update_meta(self._metadata, packet)
        choices = objects(packet.get("choices"))
        if choices:
            choice = choices[0]
            delta = object_fields(choice.get("delta"))
            yield from _content_events(delta)
            for position, tool in enumerate(objects(delta.get("tool_calls"))):
                yield from self._tool_event(tool, position)
            if choice.get("finish_reason"):
                self.complete = True
        usage = object_fields(packet.get("usage"))
        if usage:
            self._usage = chat_usage(usage)
            yield {"type": "usage", "usage": self._usage.copy()}

    def finish(self) -> Iterator[ChatEvent]:
        for _, item in sorted(self._tools.items()):
            if item.id and item.name:
                yield {
                    "type": "tool_use",
                    "id": item.id,
                    "name": item.name,
                    "input": tool_input("".join(item.parts)),
                }
        yield {
            "type": "done",
            "usage": self._usage.copy(),
            "provider": self._metadata.copy(),
        }
