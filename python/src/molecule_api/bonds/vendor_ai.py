"""OpenAI-compatible provider bonds with vendor-specific request fields."""

import json
import logging
import os
import re
from asyncio import Event
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from contextlib import aclosing, suppress
from functools import cached_property
from random import randrange
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from molecule_api.ai import (
    AiRateLimitCallback,
    AiRateLimitEvent,
    AiStreamStallCallback,
    ChatEvent,
    ChatParams,
    ErrorEvent,
    ImageInputSize,
    ImageInputTokenEstimate,
    ProviderResponseMeta,
    Thinking,
    TokenUsage,
)
from molecule_api.bonds.chat_completions import (
    ChatStream,
    _count,
    chat_body,
    chat_usage,
    nonstream_chat,
    object_fields,
    objects,
)
from molecule_api.bonds.chat_liveness import ChatLiveness
from molecule_api.bonds.json_http import _retry_after
from molecule_api.bonds.openai_compatible import (
    OpenAICompatible,
    _bounded_body,
    _notify,
)
from molecule_api.bonds.openai_responses import (
    ResponsesStream,
    nonstream_responses,
    responses_body,
    responses_usage,
)
from molecule_api.config import parse_config_number
from molecule_api.secrets import SecretDefinition


def _effort(thinking: Thinking) -> str:
    return thinking.get("effort", "high" if thinking["budgetTokens"] >= 8000 else "low")


def _tool_choice(body: dict[str, object], params: ChatParams) -> None:
    if not body.get("tools"):
        return
    choice = params.get("toolChoice")
    if choice == "required":
        body["tool_choice"] = "required"
    elif isinstance(choice, Mapping):
        body["tool_choice"] = {"type": "function", "function": {"name": choice["name"]}}


class HostedChatCompletions(OpenAICompatible):
    environments: tuple[str, ...]
    endpoint_prefix: str
    default_base: str
    default_model: str
    default_path = "/v1/chat/completions"
    long_token_field = True
    supports_images = True
    cache_system = False
    preserve_reasoning = False

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        completions_path: str | None = None,
        default_model: str | None = None,
        max_tokens: int = 4096,
        timeout_ms: float = 300_000,
        model_map: Mapping[str, str] | None = None,
        supports_server_tools: bool = True,
        on_rate_limit: AiRateLimitCallback | None = None,
    ) -> None:
        if api_key is None:
            api_key = next(
                (
                    value
                    for variable in self.environments
                    if (value := os.getenv(variable))
                ),
                "",
            )
        base = (
            base_url
            or os.getenv(f"{self.endpoint_prefix}_BASE_URL")
            or self.default_base
        )
        path = (
            completions_path
            or os.getenv(f"{self.endpoint_prefix}_COMPLETIONS_PATH")
            or self.default_path
        )
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("Use an absolute request path for the model provider.")
        self._base_url = base.rstrip("/")
        self._timeout_ms = timeout_ms
        self._model_map = dict(model_map or {})
        self._supports_server_tools = supports_server_tools
        super().__init__(
            api_key=api_key,
            endpoint=base.rstrip("/") + path,
            default_model=default_model or self.default_model,
            max_tokens=max_tokens,
            timeout_ms=timeout_ms,
            on_rate_limit=on_rate_limit,
            required_key=self.environments[0],
        )

    def _server_tools(
        self, _tools: Sequence[Mapping[str, object]]
    ) -> list[Mapping[str, object]]:
        return []

    def _request_body(
        self,
        params: ChatParams,
        model: str,
        stream: bool,
        *,
        images: bool | None = None,
        preserve_reasoning: bool | None = None,
    ) -> dict[str, object]:
        body = chat_body(
            params,
            self._model_map.get(model, model),
            params.get("maxTokens", self._max_tokens),
            stream=stream,
            official=self.long_token_field,
            supports_images=self.supports_images if images is None else images,
            cache_system=self.cache_system and bool(params.get("cacheControl")),
            preserve_reasoning=self.preserve_reasoning
            if preserve_reasoning is None
            else preserve_reasoning,
        )
        if self.long_token_field and params.get("endUserId"):
            body["user"] = body.pop("safety_identifier")
        body.pop("stop", None)
        if self._supports_server_tools and (
            server_tools := self._server_tools(params.get("serverTools", []))
        ):
            functions = body.get("tools")
            prefix = list(functions) if isinstance(functions, list) else []
            body["tools"] = prefix + server_tools
            _tool_choice(body, params)
        return body

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        return self._request_body(params, model, stream)


class HostedChatWithResponses(HostedChatCompletions):
    response_hosts: frozenset[str]

    @cached_property
    def _native_responses(self) -> "_VendorResponses":
        return _VendorResponses(self)

    def _supports_responses(self) -> bool:
        host = urlsplit(self._base_url).hostname or ""
        return host.rstrip(".") in self.response_hosts

    def _responses_params(self, params: ChatParams, model: str) -> ChatParams:
        """The native Responses transport's parameters; ``model`` is the catalog id."""
        return {
            **params,
            "requestId": params.get("requestId") or uuid4().hex,
            "model": self._model_map.get(model, model),
        }

    async def chat(self, params: ChatParams) -> AsyncIterator[ChatEvent]:
        if params.get("serverTools") and self._supports_server_tools:
            if self._supports_responses():
                events = self._native_responses.chat(
                    self._responses_params(params, params.get("model", self._model))
                )
            else:
                logging.getLogger(__name__).warning(
                    "%s server tools require an official provider endpoint.", self.name
                )
                chat_params = params.copy()
                chat_params.pop("serverTools")
                events = super().chat(chat_params)
        else:
            events = super().chat(params)
        async with aclosing(events):
            async for event in events:
                yield event

    async def close(self) -> None:
        try:
            if "_native_responses" in self.__dict__:
                await self._native_responses.close()
        finally:
            await super().close()


class _VendorResponses(OpenAICompatible):
    """Use the vendor's Responses API and keep replay state scoped to that vendor."""

    def __init__(self, owner: HostedChatWithResponses) -> None:
        self.name = owner.name
        self._replay_prefix = (
            None if self.name == "minimax" else f"{self.name}-responses-items:v1:"
        )
        super().__init__(
            api_key=owner._key,
            endpoint=f"{owner._base_url}/v1/responses",
            default_model=owner._model,
            max_tokens=owner._max_tokens,
            timeout_ms=owner._timeout_ms,
            on_rate_limit=owner._on_limit,
            required_key=owner.environments[0],
            use_responses=True,
        )

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        body = responses_body(
            params,
            model,
            params.get("maxTokens", self._max_tokens),
            stream=stream,
            replay_prefix=self._replay_prefix,
        )
        body.pop("include", None)
        if not stream:
            body.pop("stream", None)
        if self.name != "moonshot" and params.get("endUserId"):
            body["user"] = body.pop("safety_identifier")
        if self.name != "xai":
            body.pop("temperature", None)
        if self.name == "minimax":
            body["metadata"] = {
                **object_fields(body.get("metadata")),
                "mol_request_id": params["requestId"],
            }
        elif self.name == "moonshot":
            body.pop("tool_choice", None)
            body["input"] = _moonshot_search_input(body["input"])
        return body

    def _usage(self, data: Mapping[str, object], searches: int) -> TokenUsage:
        usage = object_fields(data.get("usage"))
        if self.name != "moonshot":
            details = object_fields(usage.get("input_tokens_details"))
            usage = {
                **usage,
                "input_tokens_details": {**details, "cache_write_tokens": 0},
            }
        if self.name == "xai":
            tools = object_fields(usage.get("server_side_tool_usage_details"))
            searches = _count(tools.get("web_search_calls")) or searches
        return responses_usage(usage, searches)

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        return nonstream_responses(
            packet,
            metadata,
            model,
            usage=self._completed_usage,
            replay_prefix=self._replay_prefix,
            provider_name=self.name,
            reasoning_format=(
                "content" if self.name == "minimax"
                else "none" if self.name == "moonshot"
                else "summary"
            ),
        )

    def _completed_usage(self, packet: Mapping[str, object], searches: int) -> TokenUsage:
        return self._usage(packet, 0 if self.name == "xai" else searches)

    def _stream_state(self, metadata: ProviderResponseMeta, model: str) -> ResponsesStream:
        return ResponsesStream(
            metadata,
            model,
            usage=self._usage,
            replay_prefix=self._replay_prefix,
            provider_name=self.name,
        )

    def _packet_error(
        self,
        packet: Mapping[str, object],
        params: ChatParams,
        metadata: ProviderResponseMeta,
    ) -> ErrorEvent | None:
        envelope = object_fields(packet.get("response")) or packet
        user = envelope.get("user")
        if self.name == "moonshot" and not isinstance(user, str):
            user = envelope.get("safety_identifier")
        request_id = (
            object_fields(envelope.get("metadata")).get("mol_request_id")
            if self.name == "minimax"
            else None
        )
        if not isinstance(request_id, str):
            request_id = packet.get("request_id", packet.get("requestId"))
        if (
            isinstance(user, str)
            and params.get("endUserId") is not None
            and user != params["endUserId"]
        ) or (isinstance(request_id, str) and request_id != metadata["requestId"]):
            return {
                "type": "error",
                "message": "AI service error. Please try again.",
                "errorKey": "ai.error.apiError",
            }
        return super()._packet_error(packet, params, metadata)


class XaiAI(HostedChatWithResponses):
    name = "xai"
    environments = ("XAI_API_KEY",)
    endpoint_prefix = "XAI"
    default_base = "https://api.x.ai"
    default_model = "grok-4.7"
    response_hosts = frozenset({"api.x.ai"})
    secret_definitions = (SecretDefinition("XAI_API_KEY", "xAI API key."),)

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        body = super()._body(params, model, stream)
        if "thinking" in params:
            body.pop("temperature", None)
            body["reasoning_effort"] = _effort(params["thinking"])
        return body


class AlibabaAI(HostedChatCompletions):
    name = "alibaba"
    environments = ("DASHSCOPE_API_KEY", "ALIBABA_API_KEY")
    endpoint_prefix = "DASHSCOPE"
    default_base = "https://dashscope-us.aliyuncs.com/compatible-mode"
    default_model = "qwen4-max"
    cache_system = True
    secret_definitions = (
        SecretDefinition("DASHSCOPE_API_KEY", "Alibaba DashScope API key."),
    )

    @cached_property
    def _native_responses(self) -> "_AlibabaResponses":
        return _AlibabaResponses(
            api_key=self._key,
            endpoint=f"{self._base_url}/v1/responses",
            default_model=self._model,
            max_tokens=self._max_tokens,
            timeout_ms=self._timeout_ms,
            on_rate_limit=self._on_limit,
            required_key=self.environments[0],
            use_responses=True,
        )

    async def chat(self, params: ChatParams) -> AsyncIterator[ChatEvent]:
        if params.get("serverTools") and self._supports_server_tools:
            if _is_alibaba_native_host(self._base_url):
                model = params.get("model", self._model)
                events = self._native_responses.chat(
                    {
                        **params,
                        "model": self._model_map.get(model, model),
                    }
                )
            else:
                logging.getLogger(__name__).warning(
                    "Alibaba server tools require a Model Studio endpoint."
                )
                chat_params = params.copy()
                chat_params.pop("serverTools")
                events = super().chat(chat_params)
        else:
            events = super().chat(params)
        async with aclosing(events):
            async for event in events:
                yield event

    async def close(self) -> None:
        try:
            if "_native_responses" in self.__dict__:
                await self._native_responses.close()
        finally:
            await super().close()

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        body = super()._body(params, model, stream)
        if "thinking" in params:
            body.pop("temperature", None)
            body.pop("reasoning_effort", None)
            body.update(
                enable_thinking=True, thinking_budget=params["thinking"]["budgetTokens"]
            )
        elif "tool_choice" in body:
            body.update(
                enable_thinking=False, chat_template_kwargs={"enable_thinking": False}
            )
        return body

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        return nonstream_chat(packet, metadata, usage_parser=_alibaba_chat_usage)

    def _stream_state(self, metadata: ProviderResponseMeta, model: str) -> ChatStream:
        return ChatStream(metadata, usage_parser=_alibaba_chat_usage)


def _alibaba_chat_usage(usage: Mapping[str, object]) -> TokenUsage:
    normalized = chat_usage(usage)
    details = object_fields(usage.get("prompt_tokens_details"))
    created = details.get("cache_creation_input_tokens")
    written = _count(
        created if type(created) is int else details.get("cache_write_tokens")
    )
    if written:
        normalized["inputTokens"] = max(0, normalized["inputTokens"] - written)
        normalized["cacheCreationInputTokens"] = written
    return normalized


_ALIBABA_REPLAY_PREFIX = "alibaba-responses-items:v1:"
_ALIBABA_MODEL_STUDIO_HOSTS = {
    "dashscope.aliyuncs.com",
    "cn-hongkong.dashscope.aliyuncs.com",
    "dashscope-intl.aliyuncs.com",
    "dashscope-us.aliyuncs.com",
}


def _is_alibaba_native_host(url: str) -> bool:
    hostname = (urlsplit(url).hostname or "").removesuffix(".")
    return hostname in _ALIBABA_MODEL_STUDIO_HOSTS or hostname.endswith(
        ".maas.aliyuncs.com"
    )


def _alibaba_responses_usage(
    data: Mapping[str, object], counted_searches: int
) -> TokenUsage:
    usage = object_fields(data.get("usage"))
    tools = object_fields(data.get("tool_usage"))
    search_requests = object_fields(tools.get("web_search")).get("num_requests")
    if type(search_requests) is not int:
        legacy_tools = object_fields(usage.get("x_tools"))
        legacy_count = object_fields(legacy_tools.get("web_search")).get("count")
        search_requests = (
            legacy_count if type(legacy_count) is int else counted_searches
        )
    return responses_usage(usage, _count(search_requests))


class _AlibabaResponses(OpenAICompatible):
    name = "alibaba"

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        request = responses_body(
            params,
            model,
            params.get("maxTokens", self._max_tokens),
            stream=stream,
            replay_prefix=_ALIBABA_REPLAY_PREFIX,
        )
        request.pop("include", None)
        request.pop("previous_response_id", None)
        if not stream:
            request.pop("stream", None)
        if user := request.pop("safety_identifier", None):
            request["user"] = user
        return request

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        return nonstream_responses(
            packet,
            metadata,
            model,
            usage=_alibaba_responses_usage,
            replay_prefix=_ALIBABA_REPLAY_PREFIX,
            provider_name="Alibaba",
        )

    def _stream_state(
        self, metadata: ProviderResponseMeta, model: str
    ) -> ResponsesStream:
        return ResponsesStream(
            metadata,
            model,
            usage=_alibaba_responses_usage,
            replay_prefix=_ALIBABA_REPLAY_PREFIX,
            provider_name="Alibaba",
        )


class MiniMaxAI(HostedChatWithResponses):
    name = "minimax"
    environments = ("MINIMAX_API_KEY",)
    endpoint_prefix = "MINIMAX"
    default_base = "https://api.minimax.io"
    default_model = "minimax-m4"
    cache_system = True
    response_hosts = frozenset({"api.minimax.io", "api.minimaxi.com"})
    secret_definitions = (SecretDefinition("MINIMAX_API_KEY", "MiniMax API key."),)

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        canonical = model.lower()
        m3_or_newer = canonical.startswith(("minimax-m3", "minimax-m4"))
        if (
            not m3_or_newer
            and not canonical.startswith("minimax-m2")
            and re.match(r"minimax-m[0-9]", canonical)
        ):
            raise ValueError("Unsupported MiniMax model family for this bond.")
        body = self._request_body(params, model, stream, images=m3_or_newer)
        body.pop("reasoning_effort", None)
        thinking = params.get("thinking")
        if canonical.startswith(("minimax-m4", "minimax-m3.1")):
            body["thinking"] = {"type": "adaptive"}
            if thinking and thinking.get("effort"):
                body["reasoning_effort"] = thinking["effort"]
        elif canonical.startswith("minimax-m3"):
            body["thinking"] = {"type": "adaptive" if thinking else "disabled"}
            if not thinking:
                body["chat_template_kwargs"] = {"enable_thinking": False}
        if thinking:
            body.pop("temperature", None)
        body["reasoning_split"] = True
        return body


class ZhipuAI(HostedChatCompletions):
    name = "zhipu"
    environments = ("ZHIPU_API_KEY",)
    endpoint_prefix = "ZHIPU"
    default_base = "https://api.z.ai/api/paas"
    default_model = "glm-5.4"
    default_path = "/v4/chat/completions"
    secret_definitions = (SecretDefinition("ZHIPU_API_KEY", "Zhipu AI API key."),)

    def _server_tools(
        self, tools: Sequence[Mapping[str, object]]
    ) -> list[Mapping[str, object]]:
        return [
            {
                "type": tool_type,
                tool_type: {
                    "enable": True,
                    "search_result": True,
                    **{
                        key: value
                        for key, value in tool.items()
                        if key not in {"type", "name"}
                    },
                },
            }
            for tool in tools
            if isinstance(tool_type := tool.get("type"), str)
        ]

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        body = super()._body(params, model, stream)
        if "thinking" in params:
            body.pop("temperature", None)
            body["reasoning_effort"] = _effort(params["thinking"])
        return body


# The reasoning_effort levels each Kimi K3 model accepts on Moonshot's own API
# (platform.kimi.ai/docs/api/models-overview, read 2026-12-28; every level served
# live the same day). kimi-k3.2-flash adds medium and xhigh to the three levels of
# every other kimi-k3 id. This is an allow-list, not a pass-through: the endpoint
# answers a level a model does not document with 200 and ignores it, so the turn
# would run at the upstream default, max, instead of the one the caller picked.
_KIMI_K3_EFFORT_LEVELS = frozenset({"low", "high", "max"})
_KIMI_K3_2_FLASH_EFFORT_LEVELS = frozenset({"low", "medium", "high", "xhigh", "max"})


def _kimi_effort_levels(catalog_model: str) -> frozenset[str]:
    if catalog_model == "kimi-k3.2-flash":
        return _KIMI_K3_2_FLASH_EFFORT_LEVELS
    return _KIMI_K3_EFFORT_LEVELS


def _moonshot_search_input(items: object) -> list[Mapping[str, object]]:
    """Moonshot's Responses ``input`` with every message text as content parts.

    Moonshot's server-side ``web_search`` runs only for a message item whose
    content is ``input_text`` / ``output_text`` parts: probed live 2026-12-28 on
    kimi-k3.2-flash and kimi-k3.1-pro, an item with a bare ``content`` string
    came back with no search on every send while the parts form searched every
    time. Empty text is dropped: the endpoint refuses an empty text part ("text
    content is empty") and an empty message ("must not be empty") with 400.
    Items that are not messages (function calls, their outputs, replayed search
    and reasoning items) pass through unchanged.
    """
    output: list[Mapping[str, object]] = []
    for item in objects(items):
        role = item.get("role")
        if not isinstance(role, str):
            output.append(item)
            continue
        text_type = "output_text" if role == "assistant" else "input_text"
        content = item.get("content")
        if isinstance(content, str):
            parts = [{"type": text_type, "text": content}] if content else []
        else:
            parts = [
                part
                for part in objects(content)
                if part.get("type") not in ("input_text", "output_text") or part.get("text")
            ]
        if parts:
            output.append({**item, "content": parts})
    return output


class MoonshotAI(HostedChatWithResponses):
    name = "moonshot"
    environments = ("MOONSHOT_API_KEY",)
    endpoint_prefix = "MOONSHOT"
    default_base = "https://api.moonshot.ai"
    default_model = "kimi-k3.1-pro-highspeed"
    preserve_reasoning = True
    response_hosts = frozenset({"api.moonshot.ai", "api.moonshot.cn"})
    secret_definitions = (SecretDefinition("MOONSHOT_API_KEY", "Moonshot API key."),)

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        body = super()._body(params, model, stream)
        body.pop("reasoning_effort", None)
        thinking = params.get("thinking")
        if model.startswith("kimi-k3"):
            effort = thinking.get("effort") if thinking else None
            if effort in _kimi_effort_levels(model):
                body["reasoning_effort"] = effort
        elif not model.startswith("kimi-k2.7-code"):
            if thinking:
                body["reasoning_effort"] = _effort(thinking)
            else:
                effort = os.getenv("KIMI_REASONING_EFFORT", "disabled").lower()
                if effort in {"minimal", "low", "medium", "high"}:
                    body["reasoning_effort"] = effort
                else:
                    body["thinking"] = {"type": "disabled"}
        return body

    def _responses_params(self, params: ChatParams, model: str) -> ChatParams:
        # The catalog id is still known here (the transport only sees the mapped
        # one), so the effort allow-list is applied to it.
        responses = super()._responses_params(params, model)
        thinking = responses.get("thinking")
        if (
            model.startswith("kimi-k3")
            and thinking
            and thinking.get("effort") not in _kimi_effort_levels(model)
        ):
            responses["thinking"] = {k: v for k, v in thinking.items() if k != "effort"}
        return responses


class DeepSeekAI(HostedChatCompletions):
    name = "deepseek"
    environments = ("DEEPSEEK_API_KEY",)
    endpoint_prefix = "DEEPSEEK"
    default_base = "https://api.deepseek.com"
    default_model = "deepseek-flash"
    long_token_field = False
    _requires_finish_reason = True
    secret_definitions = (SecretDefinition("DEEPSEEK_API_KEY", "DeepSeek API key."),)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        completions_path: str | None = None,
        default_model: str | None = None,
        max_tokens: int = 4096,
        timeout_ms: float = 300_000,
        model_map: Mapping[str, str] | None = None,
        supports_server_tools: bool = True,
        on_rate_limit: AiRateLimitCallback | None = None,
        on_stream_stall: AiStreamStallCallback | None = None,
        wait_for_credit: bool = False,
        first_token_timeout_ms: float | None = None,
        stream_silence_timeout_ms: float | None = None,
    ) -> None:
        super().__init__(
            api_key=api_key,
            base_url=base_url,
            completions_path=completions_path,
            default_model=default_model,
            max_tokens=max_tokens,
            timeout_ms=timeout_ms,
            model_map=model_map,
            supports_server_tools=supports_server_tools,
            on_rate_limit=on_rate_limit,
        )
        self._first_token_timeout = _deepseek_timeout(
            first_token_timeout_ms, "MOL_DEEPSEEK_FIRST_TOKEN_TIMEOUT_MS", 45_000
        )
        self._stream_silence_timeout = _deepseek_timeout(
            stream_silence_timeout_ms,
            "MOL_DEEPSEEK_STREAM_SILENCE_TIMEOUT_MS",
            60_000,
        )
        self._on_stream_stall = on_stream_stall
        self._wait_for_credit = wait_for_credit
        self._attempt_ceiling = timeout_ms

    def _stream_liveness(self, signal: Event | None) -> ChatLiveness:
        return ChatLiveness(
            self._first_token_timeout,
            self._stream_silence_timeout,
            self._attempt_ceiling,
            signal,
        )

    def _stream_stalled(
        self, model: str, progress: ChatLiveness, attempt: int, will_retry: bool
    ) -> None:
        logging.getLogger(__name__).warning(
            "DeepSeek stream stalled phase=%s attempt=%d retry=%s",
            progress.phase,
            attempt,
            will_retry,
        )
        if self._on_stream_stall is not None:
            # Host telemetry is optional and cannot replace a provider event.
            with suppress(Exception):
                self._on_stream_stall(
                    {
                        "provider": self.name,
                        "model": self._model_map.get(model, model),
                        "phase": progress.phase,
                        "stallMs": progress.elapsed_ms,
                        "attempt": attempt,
                        "willRetry": will_retry,
                        "streamedChars": progress.streamed_chars,
                        "keepAlives": progress.keep_alives,
                    }
                )

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        thinking = params.get("thinking")
        body = chat_body(
            params,
            self._model_map.get(model, model),
            params.get("maxTokens", self._max_tokens),
            stream=stream,
            official=False,
            preserve_reasoning=bool(thinking),
            empty_reasoning=True,
        )
        if self._supports_server_tools:
            functions = body.get("tools")
            tools = list(functions) if isinstance(functions, list) else []
            for spec in params.get("serverTools", ()):
                tool_type = spec.get("type")
                if tool_type in ("web_search", "deepseek_web_search"):
                    if functions and not thinking:
                        logging.getLogger(__name__).warning(
                            "DeepSeek web search alongside function tools requires thinking mode"
                        )
                        continue
                    tool_type = "deepseek_web_search"
                if isinstance(tool_type, str):
                    tools.append(
                        {
                            **{k: v for k, v in spec.items() if k != "name"},
                            "type": tool_type,
                        }
                    )
            if tools:
                body["tools"] = tools
        body["thinking"] = {"type": "enabled" if thinking else "disabled"}
        stop = [item for item in params.get("stop", ()) if item][:16]
        if stop:
            body["stop"] = stop
        else:
            body.pop("stop", None)
        if thinking:
            body.pop("temperature", None)
            body.pop("tool_choice", None)
            body["reasoning_effort"] = thinking.get(
                "effort", "max" if thinking["budgetTokens"] >= 12_000 else "high"
            )
        return body

    def estimate_image_input_tokens(
        self, image: ImageInputSize
    ) -> ImageInputTokenEstimate:
        endpoint = httpx.URL(self._endpoint)
        model = self._model_map.get(image["model"], image["model"])
        if (
            endpoint.scheme == "https"
            and endpoint.host == "api.deepseek.com"
            and endpoint.port is None
            and endpoint.raw_path in (b"/chat/completions", b"/v1/chat/completions")
            and model in ("deepseek-flash", "deepseek-v4-flash-vision-exp")
            and image["mediaType"].lower()
            in ("image/jpeg", "image/png", "image/gif", "image/webp")
        ):
            return {"known": True, "upperBoundTokens": 1024}
        return {"known": False}

    def _nonstream(
        self, packet: Mapping[str, object], metadata: ProviderResponseMeta, model: str
    ) -> Iterator[ChatEvent]:
        return nonstream_chat(
            packet, metadata, strict=True, usage_parser=_deepseek_usage
        )

    def _stream_state(self, metadata: ProviderResponseMeta, model: str) -> ChatStream:
        return ChatStream(metadata, strict=True, usage_parser=_deepseek_usage)

    def _packet_error(
        self,
        packet: Mapping[str, object],
        params: ChatParams,
        metadata: ProviderResponseMeta,
    ) -> ErrorEvent | None:
        echoed_user = packet.get("user")
        echoed_request = packet.get("request_id", packet.get("requestId"))
        if (
            isinstance(echoed_user, str)
            and params.get("endUserId") is not None
            and echoed_user != params.get("endUserId")
        ) or (
            isinstance(echoed_request, str) and echoed_request != metadata["requestId"]
        ):
            return {
                "type": "error",
                "message": "The model response identified a different request.",
                "errorKey": "ai.error.apiError",
            }
        if upstream := object_fields(packet.get("error")):
            return {
                "type": "error",
                "message": _deepseek_error_message(
                    _deepseek_error_detail(upstream), status=None
                ),
                "errorKey": "ai.error.apiError",
            }
        if packet.get("error"):
            return super()._packet_error(packet, params, metadata)
        return None

    def _is_credit_wait(self, response: httpx.Response, params: ChatParams) -> bool:
        return (
            self._wait_for_credit
            and response.status_code == 402
            and params.get("signal") is not None
        )

    async def _retry(
        self, response: httpx.Response, params: ChatParams, model: str, attempt: int
    ) -> float | None:
        status = response.status_code
        credit_wait = self._is_credit_wait(response, params)
        if status not in self._retry_statuses and not credit_wait:
            return None
        delay = _retry_after(response.headers.get("retry-after"))
        retry = credit_wait or attempt < 4
        wait = min(delay, 60) if delay is not None else 2 ** min(attempt - 1, 5)
        wait = min(wait, 30) if delay is None else wait
        retry_in_ms = wait * 1000 + randrange(500) if retry else 0
        details: AiRateLimitEvent = {
            "provider": self.name,
            "model": self._model_map.get(model, model),
            "status": status,
            "attempt": attempt,
            "willRetry": retry,
            "retryInMs": retry_in_ms,
        }
        if delay is not None:
            details["retryAfterSeconds"] = delay
        _notify(self._on_limit, details)
        if retry:
            _notify(params.get("onProviderWait"), details)
        return retry_in_ms / 1000 if retry else None

    async def _http_error(self, response: httpx.Response) -> tuple[ErrorEvent, str]:
        status = response.status_code
        detail = ""
        with suppress(
            ValueError, TimeoutError, httpx.HTTPError, RecursionError, OSError
        ):
            body = await _bounded_body(response, 65_536)
            try:
                error = object_fields(object_fields(json.loads(body)).get("error"))
                detail = _deepseek_error_detail(error)
            except ValueError:
                detail = body[:500].decode(errors="replace")
        message = _deepseek_error_message(detail, status)
        return {
            "type": "error",
            "message": message,
            "errorKey": "ai.error.apiError",
        }, message


def _deepseek_usage(usage: Mapping[str, object]) -> TokenUsage:
    result = chat_usage(usage)
    cached, uncached = (
        usage.get("prompt_cache_hit_tokens"),
        usage.get("prompt_cache_miss_tokens"),
    )
    if type(cached) is int and cached >= 0:
        result["cacheReadInputTokens"] = cached
        prompt = usage.get("prompt_tokens")
        result["inputTokens"] = max(0, prompt - cached) if type(prompt) is int else 0
    if type(uncached) is int and uncached >= 0:
        result["inputTokens"] = uncached
    searches = object_fields(usage.get("server_tool_use")).get("tool_search")
    if searches is None:
        searches = usage.get("tool_search")
    if type(searches) is int and searches > 0:
        result["webSearchRequests"] = searches
    return result


def _deepseek_timeout(configured: float | None, variable: str, fallback: int) -> float:
    for value in (configured, parse_config_number(os.getenv(variable, ""))):
        if value is not None and 0 < value <= 2_147_483_647:
            return value
    return fallback


def _deepseek_error_detail(error: Mapping[str, object]) -> str:
    return f"{error.get('code', error.get('type', ''))} {error.get('message', '')}"[
        :500
    ]


def _deepseek_error_message(detail: str, status: int | None) -> str:
    if status == 429 or (
        status is None
        and re.search(r"rate.?limit|\b429\b|quota", detail, re.IGNORECASE)
    ):
        return "AI rate limit exceeded. Please try again shortly."
    if status == 401:
        return "AI service configuration error (HTTP 401) — the API key was rejected."
    if status is None and re.search(
        r"\b401\b|authentication|unauthorized", detail, re.IGNORECASE
    ):
        return (
            "AI service authentication/configuration error — the API key was rejected."
        )
    if status in (None, 400) and re.search(
        r"context.?length|context.?window|too long|too many tokens|token.?limit",
        detail,
        re.IGNORECASE,
    ):
        return (
            "Conversation too long for the model's context window. "
            "Use /compact to free space, or start a new conversation."
        )
    if status == 402 or re.search(
        r"insufficient balance|credit balance|payment required|\b402\b",
        detail,
        re.IGNORECASE,
    ):
        return "AI service is unavailable — provider credit balance too low."
    if status == 400:
        return "AI request was invalid — check the model and request parameters."
    if status in (500, 502, 503, 504, 529) or (
        status is None
        and re.search(
            r"overload|capacity|\b5(?:00|02|03|04|29)\b", detail, re.IGNORECASE
        )
    ):
        return "AI service is temporarily overloaded. Please try again in a moment."
    if status is not None:
        return f"AI service error (HTTP {status}). Please try again."
    return "AI service error. Please try again."
