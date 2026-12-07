"""Molecule hosted translation and language metadata."""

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
from molecule_api.bonds.translation_wire import char_count, texts_of

# Code order and English names follow the original provider's language picker.
_LANGUAGES = {
    "af": "Afrikaans",
    "am": "Amharic",
    "ar": "Arabic",
    "az": "Azerbaijani",
    "be": "Belarusian",
    "bg": "Bulgarian",
    "bn": "Bangla",
    "bs": "Bosnian",
    "ca": "Catalan",
    "cs": "Czech",
    "cy": "Welsh",
    "da": "Danish",
    "de": "German",
    "el": "Greek",
    "en": "English",
    "es": "Spanish",
    "et": "Estonian",
    "eu": "Basque",
    "fa": "Persian",
    "fi": "Finnish",
    "fil": "Filipino",
    "fr": "French",
    "ga": "Irish",
    "gl": "Galician",
    "gu": "Gujarati",
    "ha": "Hausa",
    "he": "Hebrew",
    "hi": "Hindi",
    "hr": "Croatian",
    "hu": "Hungarian",
    "hy": "Armenian",
    "id": "Indonesian",
    "ig": "Igbo",
    "is": "Icelandic",
    "it": "Italian",
    "ja": "Japanese",
    "ka": "Georgian",
    "kk": "Kazakh",
    "km": "Khmer",
    "kn": "Kannada",
    "ko": "Korean",
    "ky": "Kyrgyz",
    "lo": "Lao",
    "lt": "Lithuanian",
    "lv": "Latvian",
    "mk": "Macedonian",
    "ml": "Malayalam",
    "mn": "Mongolian",
    "mr": "Marathi",
    "ms": "Malay",
    "mt": "Maltese",
    "my": "Burmese",
    "nb": "Norwegian Bokmål",
    "ne": "Nepali",
    "nl": "Dutch",
    "pa": "Punjabi",
    "pl": "Polish",
    "pt": "Portuguese",
    "pt-BR": "Brazilian Portuguese",
    "ro": "Romanian",
    "ru": "Russian",
    "si": "Sinhala",
    "sk": "Slovak",
    "sl": "Slovenian",
    "sq": "Albanian",
    "sr": "Serbian",
    "sv": "Swedish",
    "sw": "Swahili",
    "ta": "Tamil",
    "te": "Telugu",
    "th": "Thai",
    "tr": "Turkish",
    "uk": "Ukrainian",
    "ur": "Urdu",
    "uz": "Uzbek",
    "vi": "Vietnamese",
    "yo": "Yoruba",
    "zh": "Chinese",
    "zh-TW": "Chinese (Taiwan)",
    "zu": "Zulu",
}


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
        self._hosted = HostedMoleculeClient(
            "translation",
            api_key=self._key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints={429: "The project exceeded its translation request rate limit."},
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
        data = await self._hosted.post("translate", payload)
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
        return [{"language": code, "name": name} for code, name in _LANGUAGES.items()]

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}
