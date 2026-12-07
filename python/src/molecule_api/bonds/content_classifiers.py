"""OpenAI and Molecule text and image moderation transport adapters."""

import os
from base64 import b64encode
from collections.abc import Mapping
from math import isfinite
from typing import cast
from urllib.parse import urlsplit

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.content_moderation import (
    ImageModerationOptions,
    ModerationCategoryResult,
    ModerationOptions,
    ModerationResult,
)
from molecule_api.secrets import SecretDefinition

MODERATION_SERVICE_LIMITS = {"maxTextChars": 100_000, "maxImageBytes": 4 * 1024 * 1024}
_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:moderation scope.",
    402: "The project's included moderation allowance is exhausted.",
    413: "The moderation service accepts up to 100,000 text characters or 4 MB of image data.",
    429: "The project is making too many requests. Retry after the rate limit.",
    503: "The moderation service is temporarily unavailable.",
}


class OpenAIModerationError(Exception):
    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


def to_moderation_result(
    scores: Mapping[str, object],
    flags: Mapping[str, object],
    options: ModerationOptions | None = None,
) -> ModerationResult:
    options = options or {}
    wanted, threshold = set(options.get("categories", [])), options.get("threshold")
    categories: list[ModerationCategoryResult] = []
    for category, score in scores.items():
        if wanted and category not in wanted:
            continue
        if (
            not isinstance(score, (int, float))
            or isinstance(score, bool)
            or not isfinite(score)
            or not 0 <= score <= 1
        ):
            raise OpenAIModerationError(
                "The moderation response has an invalid category score.", 200
            )
        categories.append(
            {
                "category": category,
                "score": score,
                "flagged": flags.get(category) is True
                if threshold is None
                else score >= threshold,
            }
        )
    categories.sort(key=lambda row: row["score"], reverse=True)
    return {
        "flagged": any(category["flagged"] for category in categories),
        "categories": categories,
    }


class OpenAIContentClassifier:
    name = "openai"
    secret_definitions = (
        SecretDefinition(
            "OPENAI_API_KEY",
            "OpenAI API key.",
            help_url="https://platform.openai.com/api-keys",
        ),
    )

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        model: str = "omni-moderation-latest",
        timeout_ms: float = 30_000,
    ) -> None:
        self._api_key = api_key if api_key is not None else os.getenv("OPENAI_API_KEY")
        endpoint = (
            base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com"
        ).rstrip("/")
        self._path = (
            "moderations"
            if urlsplit(endpoint).path.endswith("/v1")
            else "v1/moderations"
        )
        self._http = JsonHttpClient(endpoint, timeout=timeout_ms / 1000)
        self._model = model

    async def _moderate(
        self,
        item: dict[str, object],
        options: ModerationOptions | None,
    ) -> ModerationResult:
        if not self._api_key:
            raise OpenAIModerationError("OPENAI_API_KEY is not set.", 401)
        try:
            status, payload = await self._http.post(
                self._path,
                {"model": self._model, "input": [item]},
                {"Authorization": f"Bearer {self._api_key}"},
            )
        except VendorError as error:
            raise OpenAIModerationError(
                "OpenAI moderation request failed.", error.status or 0
            ) from None
        rows = payload.get("results") if isinstance(payload, Mapping) else None
        entry = rows[0] if isinstance(rows, list) and rows else None
        if not isinstance(entry, Mapping):
            raise OpenAIModerationError("OpenAI moderation returned no result.", status)
        scores, flags = entry.get("category_scores"), entry.get("categories")
        if not isinstance(scores, Mapping) or not isinstance(flags, Mapping):
            raise OpenAIModerationError("OpenAI moderation returned no scores.", status)
        return to_moderation_result(scores, flags, options)

    async def check(
        self,
        content: str,
        options: ModerationOptions | None = None,
    ) -> ModerationResult:
        return await self._moderate({"type": "text", "text": content}, options)

    async def check_image(
        self,
        image: bytes,
        options: ImageModerationOptions | None = None,
    ) -> ModerationResult:
        mime = (options or {}).get("mimeType", "image/jpeg")
        data_url = f"data:{mime};base64,{b64encode(image).decode('ascii')}"
        return await self._moderate(
            {"type": "image_url", "image_url": {"url": data_url}}, options
        )


def _wire_options(options: ModerationOptions | None) -> dict[str, object]:
    if options is None:
        return {}
    output: dict[str, object] = {}
    if options.get("categories"):
        output["categories"] = options["categories"]
    if "threshold" in options:
        output["threshold"] = options["threshold"]
    return output


class MoleculeContentClassifier:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        api_key: str | None = None,
        *,
        services_url: str | None = None,
        timeout_ms: float = 30_000,
    ) -> None:
        self._client = HostedMoleculeClient(
            "moderation",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys={"hostedServices.error.invalidResponse"},
        )

    async def _check(self, operation: str, body: dict[str, object]) -> ModerationResult:
        payload = await self._client.post(operation, body)
        if not isinstance(payload.get("flagged"), bool) or not isinstance(
            payload.get("categories"), list
        ):
            raise MoleculeServiceError(
                "The service returned an invalid moderation result.",
                502,
                "hostedServices.error.invalidResponse",
            )
        return cast(ModerationResult, payload)

    async def check(
        self,
        content: str,
        options: ModerationOptions | None = None,
    ) -> ModerationResult:
        return await self._check(
            "check", {"content": content, **_wire_options(options)}
        )

    async def check_image(
        self,
        image: bytes,
        options: ImageModerationOptions | None = None,
    ) -> ModerationResult:
        if len(image) > MODERATION_SERVICE_LIMITS["maxImageBytes"]:
            raise MoleculeServiceError(
                _HINTS[413], 413, "hostedServices.error.inputTooLarge"
            )
        return await self._check(
            "check-image",
            {
                "image": b64encode(image).decode("ascii"),
                "mimeType": (options or {}).get("mimeType", "image/jpeg"),
                **_wire_options(options),
            },
        )
