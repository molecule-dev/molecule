"""OpenAI Responses and Chat Completions provider."""

import os
from typing import Literal

import httpx

from molecule_api.ai import AiRateLimitCallback
from molecule_api.bonds.openai_compatible import OpenAICompatible
from molecule_api.secrets import SecretDefinition

type OpenAIApi = Literal["responses", "chat-completions"]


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
        on_rate_limit: AiRateLimitCallback | None = None,
    ) -> None:
        base = (
            base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com"
        ).rstrip("/")
        try:
            official_host = httpx.URL(base).host.rstrip(".") == "api.openai.com"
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
            check_openai_quota=official_host or mode == "responses",
        )
