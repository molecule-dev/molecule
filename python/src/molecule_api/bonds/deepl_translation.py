"""DeepL v2 translation with protected literals, language lists and billing usage."""

import os
from collections.abc import Mapping
from urllib.parse import urljoin

from molecule_api.ai_translation import (
    Formality,
    LanguageType,
    ModelType,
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
    protect_text,
    texts_of,
)
from molecule_api.secrets import SecretDefinition


class DeepLTranslation:
    name = "deepl"
    secret_definitions = (
        SecretDefinition(
            "DEEPL_API_KEY",
            "DeepL API authentication key.",
            help_url="https://www.deepl.com/pro-api",
            required=True,
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        default_formality: Formality = "default",
        default_model_type: ModelType = "latency_optimized",
        timeout_ms: float = 15_000,
    ) -> None:
        key = api_key if api_key is not None else os.getenv("DEEPL_API_KEY", "")
        default_base = (
            "https://api-free.deepl.com"
            if key.endswith(":fx")
            else "https://api.deepl.com"
        )
        target = base_url or os.getenv("DEEPL_BASE_URL") or default_base

        def connect(endpoint: str) -> TranslationHttp:
            return TranslationHttp(
                "DeepL",
                key=key,
                key_var="DEEPL_API_KEY",
                header="Authorization",
                prefix="DeepL-Auth-Key ",
                base_url=endpoint,
                timeout_ms=timeout_ms,
                retries=3,
                retry_statuses=frozenset({429, 500, 502, 503, 504, 529}),
                retry_after_cap_seconds=60,
            )

        self._http = connect(target)
        language_origin = urljoin(target, "/")
        self._languages = (
            self._http
            if target.rstrip("/") == language_origin.rstrip("/")
            else connect(language_origin)
        )
        self._formality = default_formality
        self._model_type = default_model_type

    async def translate(self, params: TranslateParams) -> TranslationResult:
        translations: list[TranslatedText] = []
        for batch in batches(texts_of(params["text"]), count=50):
            translations.extend(await self._translate(batch, params))
        return {"translations": translations}

    async def _translate(
        self, batch: list[str], params: TranslateParams
    ) -> list[TranslatedText]:
        protected = (
            [
                protect_text(
                    text, params["protect"], "deepl", markup="tagHandling" in params
                )
                for text in batch
            ]
            if params.get("protect")
            else None
        )
        body: dict[str, object] = {
            "text": [item.masked for item in protected] if protected else batch,
            "target_lang": params["targetLang"],
        }
        formality, model = (
            params.get("formality", self._formality),
            params.get("modelType", self._model_type),
        )
        if formality != "default":
            body["formality"] = formality
        if model != "latency_optimized":
            body["model_type"] = model
        options: Mapping[str, object] = params
        for source, name in (
            ("sourceLang", "source_lang"),
            ("glossaryId", "glossary_id"),
            ("tagHandling", "tag_handling"),
            ("context", "context"),
        ):
            if options.get(source):
                body[name] = options[source]
        if "preserveFormatting" in params:
            body["preserve_formatting"] = params["preserveFormatting"]
        if protected is not None:
            body["tag_handling"] = params.get("tagHandling", "xml")
            body["ignore_tags"] = ["x"]
        raw = await self._http.request("POST", "v2/translate", body=body)
        rows = raw.get("translations") if isinstance(raw, Mapping) else None
        if not isinstance(rows, list) or len(rows) != len(batch):
            raise TranslationRequestError(
                "DeepL returned an invalid number of translations."
            )
        result = []
        for index, row in enumerate(rows):
            text = row.get("text") if isinstance(row, Mapping) else None
            detected = (
                row.get("detected_source_language")
                if isinstance(row, Mapping)
                else None
            )
            if not isinstance(text, str) or not isinstance(detected, str):
                raise TranslationRequestError("DeepL returned an invalid translation.")
            item: TranslatedText = {
                "text": protected[index].restore(text) if protected else text,
                "detectedSourceLang": detected,
            }
            result.append(item)
        return result

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        raw = await self._languages.request(
            "GET", "v2/languages", query={"type": type} if type is not None else None
        )
        if not isinstance(raw, list):
            raise TranslationRequestError("DeepL returned an invalid language list.")
        results = []
        for row in raw:
            if (
                not isinstance(row, Mapping)
                or not isinstance(row.get("language"), str)
                or not isinstance(row.get("name"), str)
            ):
                raise TranslationRequestError("DeepL returned an invalid language.")
            item: SupportedLanguage = {"language": row["language"], "name": row["name"]}
            if isinstance(row.get("supports_formality"), bool):
                item["supportsFormality"] = row["supports_formality"]
            results.append(item)
        return results

    async def get_usage(self) -> TranslationUsage:
        raw = await self._http.request("GET", "v2/usage")
        if (
            not isinstance(raw, Mapping)
            or not isinstance(count := raw.get("character_count"), int)
            or not isinstance(limit := raw.get("character_limit"), (int, float))
        ):
            raise TranslationRequestError("DeepL returned invalid usage totals.")
        return {"characterCount": count, "characterLimit": limit}
