"""OpenAI Responses and Chat Completions provider."""

import os
from typing import Literal

import httpx

from molecule_api.ai import AiRateLimitCallback, ChatParams
from molecule_api.bonds.openai_compatible import OpenAICompatible
from molecule_api.secrets import SecretDefinition

type OpenAIApi = Literal["responses", "chat-completions"]
type OpenAIQuotaSemantics = Literal["openai", "retryable"]


class OpenAIChat(OpenAICompatible):
    name = "openai"
    secret_definitions = (
        SecretDefinition(
            "OPENAI_API_KEY",
            "OpenAI API key.",
            help_url="https://platform.openai.com/api-keys",
        ),
        SecretDefinition(
            "OPENAI_BASE_URL", "Optional OpenAI-compatible endpoint override."
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str = "gpt-6-luna",
        max_tokens: int = 4096,
        timeout_ms: float = 300_000,
        api: OpenAIApi | None = None,
        quota_semantics: OpenAIQuotaSemantics | None = None,
        on_rate_limit: AiRateLimitCallback | None = None,
    ) -> None:
        base = (
            base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com"
        ).rstrip("/")
        try:
            host = httpx.URL(base).host.rstrip(".")
            official_host = host == "api.openai.com"
        except httpx.InvalidURL:
            raise ValueError("The OpenAI endpoint is invalid.") from None
        mode = (
            api
            or os.getenv("OPENAI_API_MODE")
            or ("responses" if official_host else "chat-completions")
        )
        if mode not in ("responses", "chat-completions"):
            raise ValueError(
                "The OpenAI API mode must be responses or chat-completions."
            )
        versioned = base if base.endswith("/v1") else base + "/v1"
        endpoint = versioned + (
            "/responses" if mode == "responses" else "/chat/completions"
        )
        super().__init__(
            api_key=api_key
            if api_key is not None
            else os.getenv("OPENAI_API_KEY") or "",
            endpoint=endpoint,
            default_model=default_model,
            max_tokens=max_tokens,
            timeout_ms=timeout_ms,
            on_rate_limit=on_rate_limit,
            official=True,
            required_key="OPENAI_API_KEY" if official_host else None,
            use_responses=mode == "responses",
            check_openai_quota=(
                quota_semantics == "openai"
                if quota_semantics is not None
                else official_host or host.endswith(".openai.azure.com")
            ),
        )

    def _body(self, params: ChatParams, model: str, stream: bool) -> dict[str, object]:
        if self._use_responses and (system := params.get("system")):
            request = params.copy()
            request.pop("system", None)
            body = super()._body(request, model, stream)
            messages = body.get("input")
            if isinstance(messages, list):
                messages.insert(0, {"role": "developer", "content": system})
        else:
            body = super()._body(params, model, stream)
        if not stream:
            body.pop("stream", None)
        return body
