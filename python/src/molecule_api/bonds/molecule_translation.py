"""Molecule hosted translation and language metadata."""

import asyncio
import os
from collections.abc import Mapping

from molecule_api.ai_translation import (
    LanguageType,
    SupportedLanguage,
    TranslatedText,
    TranslateParams,
    TranslationResult,
    TranslationUsage,
)
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.bonds.translation_languages import language_catalog
from molecule_api.bonds.translation_wire import char_count, texts_of


class MoleculeTranslation:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 120_000,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("MOLECULE_API_KEY")
        self._characters = 0
        self._timeout_seconds = timeout_ms / 1000
        self._hosted = HostedMoleculeClient(
            "translation",
            api_key=self._key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints={429: "The project exceeded its translation request rate limit."},
            error_keys=("hostedServices.error.upstreamFailed",),
        )

    async def translate(self, params: TranslateParams) -> TranslationResult:
        if not self._key:
            raise MoleculeServiceError(
                "Set MOLECULE_API_KEY to use hosted translation.",
                401,
                "aiTranslationMolecule.error.missingKey",
            )
        texts = texts_of(params["text"])
        payload: dict[str, object] = {
            "text": params["text"],
            "targetLang": params["targetLang"],
        }
        fields: Mapping[str, object] = params
        for key in ("sourceLang", "protect", "context"):
            if fields.get(key):
                payload[key] = fields[key]
        try:
            async with asyncio.timeout(self._timeout_seconds):
                data = await self._hosted.post("translate", payload)
        except TimeoutError:
            raise MoleculeServiceError(
                "The hosted translation request timed out.", 504
            ) from None
        self._characters += sum(map(char_count, texts))
        items = data.get("translations")
        if not isinstance(items, list) or len(items) != len(texts):
            raise MoleculeServiceError(
                "The hosted service returned an invalid number of translations.", 502
            )
        result: list[TranslatedText] = []
        for item in items:
            text = item.get("text") if isinstance(item, Mapping) else None
            detected = (
                item.get("detectedSourceLang") if isinstance(item, Mapping) else None
            )
            if not isinstance(text, str) or not isinstance(detected, str):
                raise MoleculeServiceError(
                    "The hosted service returned an invalid translation.", 502
                )
            result.append({"text": text, "detectedSourceLang": detected})
        return {"translations": result}

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        return language_catalog()

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}
