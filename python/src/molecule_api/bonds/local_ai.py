"""AI provider for a local or self-hosted OpenAI-compatible model."""

import os

from molecule_api.ai import AiRateLimitCallback
from molecule_api.bonds.openai_compatible import OpenAICompatible
from molecule_api.secrets import SecretDefinition


class LocalAI(OpenAICompatible):
    name = "local"
    secret_definitions = (
        SecretDefinition("LOCAL_AI_BASE_URL", "OpenAI-compatible model service URL."),
        SecretDefinition("LOCAL_AI_API_KEY", "Optional model service Bearer token."),
    )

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
            or os.getenv("LOCAL_AI_BASE_URL")
            or os.getenv("OLLAMA_BASE_URL")
            or "http://localhost:11434/v1"
        )
        super().__init__(
            endpoint=base.rstrip("/") + "/chat/completions",
            api_key=api_key
            if api_key is not None
            else os.getenv("LOCAL_AI_API_KEY") or "",
            default_model=model or os.getenv("LOCAL_AI_MODEL") or "llama3.1",
            timeout_ms=timeout_ms,
            on_rate_limit=on_rate_limit,
        )
        self._metadata_endpoint = base.rstrip("/")
