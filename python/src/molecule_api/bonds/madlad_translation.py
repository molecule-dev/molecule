"""MADLAD-400 sidecar operations with checked placeholder recovery."""

import asyncio
import os
import re
from collections.abc import Mapping
from collections.abc import Set as AbstractSet

from babel import Locale, UnknownLocaleError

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
    split_protected,
    texts_of,
)
from molecule_api.secrets import SecretDefinition

_MARKERS = (
    ("[{}]", re.compile(r"\[\s*([0-9]{1,12})\s*\]")),
    ("<x{}/>", re.compile(r"<\s*x\s*([0-9]{1,12})\s*/?\s*>")),
    ("⟦{}⟧", re.compile(r"⟦\s*([0-9]{1,12})\s*⟧")),
)
_ALIASES = {"nb": "no", "iw": "he", "in": "id", "tl": "fil"}
_CHINESE_TRADITIONAL = {"hant", "tw", "hk", "mo"}


class UnsupportedTranslationLanguage(ValueError):
    code = "UNSUPPORTED_LANGUAGE"

    def __init__(self, language: str, target: str) -> None:
        super().__init__(
            f'MADLAD-400 has no target language "{language}" (looked for <2{target}>).'
        )
        self.target_lang = language


def to_madlad_language(code: str, known: AbstractSet[str]) -> str:
    clean = code.strip()
    if clean in known:
        return clean
    base, *qualifiers = clean.lower().replace("_", "-").split("-")
    if base == "zh":
        return (
            "zh_Hant"
            if any(part in _CHINESE_TRADITIONAL for part in qualifiers)
            else "zh"
        )
    return _ALIASES.get(base, base)


def _language_name(code: str, locale: Locale) -> str:
    if "_" in code or "-" in code:
        try:
            return Locale.parse(code.replace("-", "_")).get_display_name(locale) or code
        except (ValueError, UnknownLocaleError):
            return code
    return locale.languages.get(code, code)


def _mask(pieces: list[str], template: str) -> str:
    result = [pieces[0]]
    for index, piece in enumerate(pieces[1:]):
        result.extend((template.format(index), piece))
    return "".join(result)


def _restore(value: str, pattern: re.Pattern[str], literals: list[str]) -> str:
    return pattern.sub(lambda match: literals[int(match[1])], value)


def _with_spaces(original: str, translated: str) -> str:
    leading = original[: len(original) - len(original.lstrip())]
    trailing = original[len(original.rstrip()) :]
    return leading + translated.strip() + trailing


class MadladTranslation:
    name = "madlad"
    secret_definitions = (
        SecretDefinition("MADLAD_API_KEY", "Optional MADLAD sidecar Bearer token."),
    )

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        batch_size: int = 32,
        beam_size: int = 1,
        max_length: int = 256,
        timeout_ms: float = 10 * 60 * 1000,
    ) -> None:
        self._http = TranslationHttp(
            "MADLAD",
            base_url=base_url
            or os.getenv("MADLAD_BASE_URL")
            or "http://127.0.0.1:8765",
            key=api_key,
            key_var="MADLAD_API_KEY",
            header="Authorization",
            prefix="Bearer ",
            retries=3,
            retry_statuses=frozenset({None, 429, 502, 503, 504}),
            timeout_ms=timeout_ms,
            require_key=False,
        )
        self._batch_size = max(1, batch_size)
        self._beam_size = beam_size
        self._max_length = max_length
        self._characters = 0
        self._languages: tuple[str, ...] | None = None
        self._setup = asyncio.Lock()

    async def _language_codes(self) -> tuple[str, ...]:
        async with self._setup:
            if self._languages is None:
                data = await self._http.request("GET", "languages")
                codes = data.get("languages") if isinstance(data, Mapping) else None
                if not isinstance(codes, list) or any(
                    not isinstance(code, str) for code in codes
                ):
                    raise TranslationRequestError(
                        "MADLAD returned an invalid language list."
                    )
                self._languages = tuple(codes)
            return self._languages

    async def _send(self, texts: list[str], target: str) -> list[str]:
        translated = []
        for batch in batches(texts, count=self._batch_size):
            data = await self._http.request(
                "POST",
                "translate",
                body={
                    "texts": batch,
                    "target": target,
                    "beamSize": self._beam_size,
                    "maxLength": self._max_length,
                },
            )
            values = data.get("translations") if isinstance(data, Mapping) else None
            if (
                not isinstance(values, list)
                or len(values) != len(batch)
                or any(not isinstance(value, str) for value in values)
            ):
                raise TranslationRequestError("MADLAD returned invalid translations.")
            translated.extend(values)
        return translated

    async def translate(self, params: TranslateParams) -> TranslationResult:
        texts = texts_of(params["text"])
        if not texts:
            return {"translations": []}
        known = set(await self._language_codes())
        target = to_madlad_language(params["targetLang"], known)
        if target not in known:
            raise UnsupportedTranslationLanguage(params["targetLang"], target)
        self._characters += sum(map(char_count, texts))
        inputs = [split_protected(text, params.get("protect", ())) for text in texts]
        pending = list(range(len(inputs)))
        output = [""] * len(inputs)
        for template, pattern in _MARKERS:
            if not pending:
                break
            values = await self._send(
                [_mask(inputs[index][0], template) for index in pending], target
            )
            retry = []
            for index, value in zip(pending, values, strict=True):
                _, literals = inputs[index]
                indices = sorted(int(match[1]) for match in pattern.finditer(value))
                if indices == list(range(len(literals))):
                    output[index] = _restore(value, pattern, literals)
                else:
                    retry.append(index)
            pending = retry

        if pending:
            await self._translate_pieces(inputs, output, pending, target)
        source = params.get("sourceLang", "")
        outcome: list[TranslatedText] = [
            {"text": value, "detectedSourceLang": source} for value in output
        ]
        return {"translations": outcome}

    async def _translate_pieces(
        self,
        inputs: list[tuple[list[str], list[str]]],
        output: list[str],
        pending: list[int],
        target: str,
    ) -> None:
        jobs = [
            (document, index, piece)
            for document in pending
            for index, piece in enumerate(inputs[document][0])
            if any(character.isalnum() for character in piece)
        ]
        translated = await self._send([piece.strip() for _, _, piece in jobs], target)
        for (document, index, piece), value in zip(jobs, translated, strict=True):
            inputs[document][0][index] = _with_spaces(piece, value)
        for document in pending:
            pieces, originals = inputs[document]
            output[document] = pieces[0] + "".join(
                token + piece
                for token, piece in zip(originals, pieces[1:], strict=True)
            )

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        locale = Locale.parse("en")
        return [
            {"language": code, "name": _language_name(code, locale)}
            for code in await self._language_codes()
        ]

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}
