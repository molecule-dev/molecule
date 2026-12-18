"""Google Gemini chat over generateContent and streamGenerateContent."""

import os
import re
from collections.abc import Iterator, Mapping, Sequence
from urllib.parse import quote

import httpx

from molecule_api.ai import (
    AiRateLimitCallback,
    ChatEvent,
    ChatMessage,
    ChatParams,
    ProviderResponseMeta,
    TokenUsage,
    ToolUse,
)
from molecule_api.bonds.chat_completions import _count, object_fields, objects
from molecule_api.bonds.openai_compatible import ChatHttp, StreamState
from molecule_api.secrets import SecretDefinition

_SIGNATURE = re.compile(r"[A-Za-z0-9+/_-]+={0,2}")
_FOREIGN_SIGNATURE = "skip_thought_signature_validator"
# An allow-list on purpose: an id it does not match only sends no thinking
# block, where a wrong match would fail the whole request. It matches by
# version number, and gemini-helium (the successor of gemini-4-hydrogen) has
# none, so it is named here — otherwise its effort levels were never sent.
_THINKING_MODELS = re.compile(
    r"gemini-2\.5|gemini-[3-9]|gemini-helium|thinking", re.IGNORECASE
)


def gemini_contents(messages: Sequence[ChatMessage]) -> list[dict[str, object]]:
    names = {
        block["id"]: block["name"]
        for message in messages
        if not isinstance(message["content"], str)
        for block in message["content"]
        if block["type"] == "tool_use"
    }
    contents: list[dict[str, object]] = []
    for message in messages:
        role, content = message["role"], message["content"]
        if role == "system":
            continue
        parts: list[dict[str, object]] = []
        if isinstance(content, str):
            parts.append({"text": content})
        else:
            for block in content:
                match block["type"]:
                    case "text":
                        parts.append({"text": block["text"]})
                    case "tool_use":
                        signature = block.get("signature", "")
                        parts.append(
                            {
                                "functionCall": {
                                    "name": block["name"],
                                    "args": block["input"]
                                    if block["input"] is not None
                                    else {},
                                },
                                "thoughtSignature": signature
                                if _SIGNATURE.fullmatch(signature)
                                else _FOREIGN_SIGNATURE,
                            }
                        )
                    case "tool_result":
                        value = block["content"]
                        parts.append(
                            {
                                "functionResponse": {
                                    "name": names.get(
                                        block["tool_use_id"], block["tool_use_id"]
                                    ),
                                    "response": value
                                    if isinstance(value, Mapping)
                                    else {"result": value},
                                }
                            }
                        )
                    case _:
                        parts.append(
                            {
                                "inlineData": {
                                    "mimeType": block["mediaType"],
                                    "data": block["data"],
                                }
                            }
                        )
        contents.append(
            {"role": "model" if role == "assistant" else "user", "parts": parts}
        )
    return contents


def gemini_body(params: ChatParams, model: str) -> dict[str, object]:
    body = dict(params.get("extraBody", {}))
    generation = dict(object_fields(body.get("generationConfig")))
    body["contents"] = gemini_contents(params["messages"])
    body.pop("tools", None)
    body.pop("toolConfig", None)
    if params.get("system"):
        body["systemInstruction"] = {"parts": [{"text": params["system"]}]}
    functions = params.get("tools", ())
    search = any(
        tool.get("type") == "google_search" for tool in params.get("serverTools", ())
    )
    tools: list[dict[str, object]] = []
    if functions:
        tools.append(
            {
                "functionDeclarations": [
                    {
                        "name": tool["name"],
                        "description": tool["description"],
                        "parameters": tool["parameters"],
                    }
                    for tool in functions
                ]
            }
        )
    if search:
        tools.append({"google_search": {}})
    if tools:
        body["tools"] = tools
        choice = params.get("toolChoice")
        config: dict[str, object] = {}
        if functions and choice:
            calling: dict[str, object] = {"mode": "AUTO" if choice == "auto" else "ANY"}
            if isinstance(choice, Mapping):
                calling["allowedFunctionNames"] = [choice["name"]]
            config["functionCallingConfig"] = calling
        if search and functions:
            config["includeServerSideToolInvocations"] = True
        if config:
            body["toolConfig"] = config
    if "temperature" in params:
        generation["temperature"] = params["temperature"]
    if "maxTokens" in params:
        generation["maxOutputTokens"] = params["maxTokens"]
    if "thinking" in params and _THINKING_MODELS.search(model):
        thinking = params["thinking"]
        config = (
            {"thinkingLevel": thinking["effort"]}
            if thinking.get("effort")
            else {"thinkingBudget": thinking["budgetTokens"]}
        )
        generation["thinkingConfig"] = {"includeThoughts": True, **config}
    if generation:
        body["generationConfig"] = generation
    return body


class _GeminiStream:
    def __init__(self, meta: ProviderResponseMeta) -> None:
        self._meta = meta
        self._usage: dict[str, object] = {}
        self._tool_counter = 0
        self._search_calls = 0
        self._grounded = 0
        self.complete = False

    def _token_usage(self) -> TokenUsage:
        cached = _count(self._usage.get("cachedContentTokenCount"))
        reasoning = self._usage.get("thoughtsTokenCount")
        reasoning_count = _count(reasoning)
        candidates = _count(self._usage.get("candidatesTokenCount"))
        result: TokenUsage = {
            "inputTokens": max(0, _count(self._usage.get("promptTokenCount")) - cached),
            "outputTokens": candidates + reasoning_count,
        }
        if cached:
            result["cacheReadInputTokens"] = cached
        if type(reasoning) is int:
            result["reasoningOutputTokens"] = reasoning_count
        if reasoning_count:
            result["meteredOutputTokens"] = candidates
        searches = max(self._search_calls, self._grounded)
        if searches:
            result["webSearchRequests"] = searches
        return result

    def _part(self, part: Mapping[str, object]) -> Iterator[ChatEvent]:
        if isinstance(text := part.get("text"), str) and text:
            yield {
                "type": "thinking" if part.get("thought") is True else "text",
                "content": text,
            }
            return
        search = object_fields(part.get("toolCall"))
        if search.get("toolType") == "GOOGLE_SEARCH_WEB":
            queries = object_fields(search.get("args")).get("queries")
            self._search_calls += len(queries) if isinstance(queries, list) else 1
        function = object_fields(part.get("functionCall"))
        if isinstance(name := function.get("name"), str) and name:
            self._tool_counter += 1
            call_id = f"call_{self._tool_counter}"
            yield {"type": "tool_use_start", "id": call_id, "name": name}
            args = function.get("args")
            call: ToolUse = {
                "type": "tool_use",
                "id": call_id,
                "name": name,
                "input": args if args is not None else {},
            }
            if isinstance(signature := part.get("thoughtSignature"), str) and signature:
                call["signature"] = signature
            yield call

    def events(self, packet: Mapping[str, object]) -> Iterator[ChatEvent]:
        if isinstance(response_id := packet.get("responseId"), str):
            self._meta["responseId"] = response_id
        if isinstance(model := packet.get("modelVersion"), str):
            self._meta["model"] = model
        if object_fields(packet.get("promptFeedback")).get("blockReason"):
            yield {
                "type": "error",
                "message": "Gemini rejected the prompt.",
                "errorKey": "ai.error.apiError",
            }
            return
        candidates = objects(packet.get("candidates"))
        searches_before = max(self._search_calls, self._grounded)
        if candidates:
            candidate = candidates[0]
            searches = object_fields(candidate.get("groundingMetadata")).get(
                "webSearchQueries"
            )
            if isinstance(searches, list):
                self._grounded = max(self._grounded, len(searches))
            for part in objects(object_fields(candidate.get("content")).get("parts")):
                yield from self._part(part)
            if candidate.get("finishReason"):
                self.complete = True
        usage = object_fields(packet.get("usageMetadata"))
        if usage or max(self._search_calls, self._grounded) > searches_before:
            self._usage.update(usage)
            yield {"type": "usage", "usage": self._token_usage()}

    def finish(self) -> Iterator[ChatEvent]:
        yield {
            "type": "done",
            "usage": self._token_usage(),
            "provider": self._meta.copy(),
        }


class GoogleAI(ChatHttp):
    name = "google"
    _key_header = "X-Goog-Api-Key"
    _key_prefix = ""
    secret_definitions = (SecretDefinition("GOOGLE_AI_API_KEY", "Gemini API key."),)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str | None = None,
        timeout_ms: float = 300_000,
        on_rate_limit: AiRateLimitCallback | None = None,
    ) -> None:
        base = (
            base_url
            or os.getenv("GOOGLE_AI_BASE_URL")
            or "https://generativelanguage.googleapis.com/v1beta"
        ).rstrip("/")
        try:
            official = (
                httpx.URL(base).host.rstrip(".") == "generativelanguage.googleapis.com"
            )
        except httpx.InvalidURL:
            raise ValueError("The Gemini endpoint is invalid.") from None
        super().__init__(
            api_key=api_key
            if api_key is not None
            else os.getenv("GOOGLE_AI_API_KEY") or "",
            endpoint=base,
            default_model=model or os.getenv("GOOGLE_AI_MODEL") or "gemini-helium",
            timeout_ms=timeout_ms,
            on_rate_limit=on_rate_limit,
            required_key="GOOGLE_AI_API_KEY" if official else None,
        )

    def _request_endpoint(self, model: str, stream: bool) -> str:
        encoded = quote(model, safe="")
        action = "streamGenerateContent?alt=sse" if stream else "generateContent"
        return f"{self._endpoint}/models/{encoded}:{action}"

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        return gemini_body(params, model)

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        state = _GeminiStream(metadata)
        for event in state.events(packet):
            if event["type"] != "usage":
                yield event
            if event["type"] == "error":
                return
        yield from state.finish()

    def _stream_state(self, metadata: ProviderResponseMeta, model: str) -> StreamState:
        return _GeminiStream(metadata)
