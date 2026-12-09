"""Google Cloud Translation Basic with HTML-mode literal preservation."""

import os
import re
from collections.abc import Mapping
from urllib.parse import urlsplit

from molecule_api.ai_translation import (
    LanguageType,
    SupportedLanguage,
    TranslatedText,
    TranslateParams,
    TranslationResult,
    TranslationUsage,
)
from molecule_api.bonds.translation_wire import (
    TranslationHttp,
    TranslationRequestError,
    batches,
    char_count,
    protect_text,
    texts_of,
)
from molecule_api.secrets import SecretDefinition

_PATH = "language/translate/v2"


def _items(raw: object, key: str) -> list[object]:
    data = raw.get("data") if isinstance(raw, Mapping) else None
    items = data.get(key) if isinstance(data, Mapping) else None
    if not isinstance(items, list):
        raise TranslationRequestError(f"Google Translate returned invalid {key}.")
    return items


class GoogleTranslation:
    name = "google"
    secret_definitions = (
        SecretDefinition(
            "GOOGLE_TRANSLATE_API_KEY",
            "Google Cloud Translation API key.",
            help_url="https://cloud.google.com/translate",
            required=True,
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        target = (
            base_url
            or os.getenv("GOOGLE_TRANSLATE_BASE_URL")
            or "https://translation.googleapis.com"
        )
        try:
            origin = urlsplit(target)._replace(path="").geturl()
        except ValueError:
            raise ValueError(
                "Google translation requires an HTTPS or private HTTP endpoint."
            ) from None
        self._http = TranslationHttp(
            "Google",
            key=api_key,
            key_var="GOOGLE_TRANSLATE_API_KEY",
            header="X-goog-api-key",
            base_url=origin,
            timeout_ms=timeout_ms,
            retries=5,
            retry_statuses=frozenset({429, 500, 502, 503, 504}),
            rate_limit_body_matchers={403: re.compile(rb"rate ?limit", re.IGNORECASE)},
            honor_retry_after=False,
        )
        self._characters = 0

    async def translate(self, params: TranslateParams) -> TranslationResult:
        translations: list[TranslatedText] = []
        for batch in batches(texts_of(params["text"]), count=128, chars=25_000):
            translations.extend(await self._translate(batch, params))
        return {"translations": translations}

    async def _translate(
        self, batch: list[str], params: TranslateParams
    ) -> list[TranslatedText]:
        protected = [
            protect_text(
                text,
                params.get("protect", ()),
                "google",
                markup="tagHandling" in params,
            )
            for text in batch
        ]
        body: dict[str, object] = {
            "q": [item.masked for item in protected],
            "target": params["targetLang"],
            "format": "html",
        }
        if params.get("sourceLang"):
            body["source"] = params["sourceLang"]
        raw = await self._http.request("POST", _PATH, body=body)
        self._characters += sum(map(char_count, batch))
        rows = _items(raw, "translations")
        if len(rows) != len(batch):
            raise TranslationRequestError(
                "Google Translate returned an invalid number of translations."
            )
        result = []
        for row, item in zip(rows, protected, strict=True):
            text = row.get("translatedText") if isinstance(row, Mapping) else None
            detected = (
                row.get("detectedSourceLanguage") if isinstance(row, Mapping) else None
            )
            if not isinstance(text, str):
                raise TranslationRequestError(
                    "Google Translate returned an invalid translation."
                )
            normalized: TranslatedText = {
                "text": item.restore(text),
                "detectedSourceLang": detected
                if isinstance(detected, str)
                else params.get("sourceLang", ""),
            }
            result.append(normalized)
        return result

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        raw = await self._http.request(
            "GET", f"{_PATH}/languages", query={"target": "en"}
        )
        langs = []
        for row in _items(raw, "languages"):
            if not isinstance(row, Mapping) or not isinstance(
                language := row.get("language"), str
            ):
                raise TranslationRequestError(
                    "Google Translate returned an invalid language."
                )
            name = row.get("name")
            item: SupportedLanguage = {
                "language": language,
                "name": name if isinstance(name, str) else language,
            }
            langs.append(item)
        return langs

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}
