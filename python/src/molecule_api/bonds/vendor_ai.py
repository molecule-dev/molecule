"""OpenAI-compatible provider bonds with vendor-specific request fields."""

import os
import re
from collections.abc import Mapping, Sequence

from molecule_api.ai import AiRateLimitCallback, ChatParams, Thinking
from molecule_api.bonds.chat_completions import chat_body
from molecule_api.bonds.openai_compatible import OpenAICompatible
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
        self, tools: Sequence[Mapping[str, object]]
    ) -> list[Mapping[str, object]]:
        return list(tools)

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
        if self._supports_server_tools and params.get("serverTools"):
            functions = body.get("tools")
            prefix = list(functions) if isinstance(functions, list) else []
            body["tools"] = prefix + self._server_tools(params["serverTools"])
            _tool_choice(body, params)
        return body

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        return self._request_body(params, model, stream)


class XaiAI(HostedChatCompletions):
    name = "xai"
    environments = ("XAI_API_KEY",)
    endpoint_prefix = "XAI"
    default_base = "https://api.x.ai"
    default_model = "grok-4.7"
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


class MiniMaxAI(HostedChatCompletions):
    name = "minimax"
    environments = ("MINIMAX_API_KEY",)
    endpoint_prefix = "MINIMAX"
    default_base = "https://api.minimax.io"
    default_model = "minimax-m4"
    cache_system = True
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
                    key: value
                    for key, value in tool.items()
                    if key not in {"type", "name"}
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


class MoonshotAI(HostedChatCompletions):
    name = "moonshot"
    environments = ("MOONSHOT_API_KEY",)
    endpoint_prefix = "MOONSHOT"
    default_base = "https://api.moonshot.ai"
    default_model = "kimi-k3.1-pro-highspeed"
    preserve_reasoning = True
    secret_definitions = (SecretDefinition("MOONSHOT_API_KEY", "Moonshot API key."),)

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        body = super()._body(params, model, stream)
        body.pop("reasoning_effort", None)
        thinking = params.get("thinking")
        if model.startswith("kimi-k3"):
            if thinking and thinking.get("effort") in {"low", "high", "max"}:
                body["reasoning_effort"] = thinking["effort"]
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


class DeepSeekAI(HostedChatCompletions):
    name = "deepseek"
    environments = ("DEEPSEEK_API_KEY",)
    endpoint_prefix = "DEEPSEEK"
    default_base = "https://api.deepseek.com"
    default_model = "deepseek-flash"
    long_token_field = False
    supports_images = False
    secret_definitions = (SecretDefinition("DEEPSEEK_API_KEY", "DeepSeek API key."),)

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        thinking = params.get("thinking")
        body = self._request_body(
            params, model, stream, preserve_reasoning=bool(thinking)
        )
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
