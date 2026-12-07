"""Batched localization using the application's configured AI provider."""

import json
import os
from collections.abc import Mapping

from molecule_api.ai import AI, AIProvider, ChatParams
from molecule_api.ai_translation import (
    LanguageType,
    SupportedLanguage,
    TranslatedText,
    TranslateParams,
    TranslationResult,
    TranslationUsage,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.translation_languages import LANGUAGE_NAMES, language_catalog
from molecule_api.bonds.translation_wire import (
    ProtectedText,
    char_count,
    protect_text,
    texts_of,
)


def system_prompt(
    target: str, source: str = "", context: str = "", instructions: str = ""
) -> str:
    origin = (
        LANGUAGE_NAMES.get(source, source)
        if source
        else "the source language (detect it)"
    )
    heading = f'You are a professional software localizer. Translate every string from {origin} into {LANGUAGE_NAMES.get(target, target)} (language code "{target}").'
    lines = [
        heading,
        'The input is a JSON object {"strings": [...]}. Answer with only a JSON object {"translations": [...]} with one translation per input in the same order.',
        "Copy numbered placeholders such as ⟦0⟧ exactly once. You may move them to match the grammar of the target language.",
        r"Keep literal escape sequences such as \n exactly as written and preserve leading and trailing spaces.",
        "Use natural wording for buttons, labels and messages. Keep product names, code, filenames and URLs unchanged.",
        "Return text already in the target language, numbers and symbols unchanged.",
    ]
    if context:
        lines.append("Context about these texts: " + context)
    if instructions:
        lines.append(instructions)
    return "\n".join(lines)


def parse_translations(answer: str, expected: int) -> list[str] | None:
    start = answer.find("{")
    end = answer.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(answer[start : end + 1])
    except (ValueError, RecursionError):
        return None
    rows = parsed.get("translations") if isinstance(parsed, Mapping) else None
    return (
        rows
        if isinstance(rows, list)
        and len(rows) == expected
        and all(isinstance(row, str) for row in rows)
        else None
    )


class LlmTranslationError(Exception):
    def __init__(self, message: str, error_key: str | None = None) -> None:
        super().__init__(message)
        self.error_key = error_key


class LlmTranslation:
    name = "llm"

    def __init__(
        self,
        *,
        ai: AIProvider | None = None,
        bonds: BondRegistry | None = None,
        model: str | None = None,
        batch_size: int = 40,
        temperature: float = 0,
        instructions: str = "",
    ) -> None:
        self._provider = ai
        self._bonds = bonds
        self._model = model if model is not None else os.getenv("LLM_TRANSLATION_MODEL")
        self._batch_size = max(1, batch_size)
        self._temperature = temperature
        self._instructions = instructions
        self._characters = 0

    def set_default_translation_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _get_ai(self) -> AIProvider:
        if self._provider is not None:
            return self._provider
        if self._bonds is None:
            raise LookupError(
                "Bond an AI provider before using language-model translation."
            )
        return AI(self._bonds).require_provider()

    async def _ask(
        self, provider: AIProvider, strings: list[str], prompt: str
    ) -> list[str] | None:
        request: ChatParams = {
            "system": prompt,
            "messages": [
                {
                    "role": "user",
                    "content": json.dumps(
                        {"strings": strings}, ensure_ascii=False, separators=(",", ":")
                    ),
                }
            ],
            "temperature": self._temperature,
            "maxTokens": max(1024, sum(map(char_count, strings)) * 4),
        }
        if self._model:
            request["model"] = self._model
        answer = []
        async for event in provider.chat(request):
            if event["type"] == "text":
                answer.append(event["content"])
            elif event["type"] == "error":
                raise LlmTranslationError(
                    "The translation model returned an error.", event.get("errorKey")
                )
        return parse_translations("".join(answer), len(strings))

    async def _translate(
        self,
        provider: AIProvider,
        inputs: list[ProtectedText],
        indices: list[int],
        output: list[str],
        prompt: str,
    ) -> None:
        if not indices:
            return
        result = await self._ask(
            provider, [inputs[index].masked for index in indices], prompt
        )
        pending = []
        for position, index in enumerate(indices):
            if result is not None and inputs[index].intact(result[position]):
                output[index] = inputs[index].restore(result[position])
            else:
                pending.append(index)
        if not pending:
            return
        if len(indices) == 1:
            index = indices[0]
            result = await self._ask(provider, [inputs[index].masked], prompt)
            if result is not None and inputs[index].intact(result[0]):
                output[index] = inputs[index].restore(result[0])
            return
        middle = (len(pending) + 1) // 2
        await self._translate(provider, inputs, pending[:middle], output, prompt)
        await self._translate(provider, inputs, pending[middle:], output, prompt)

    async def translate(self, params: TranslateParams) -> TranslationResult:
        texts = texts_of(params["text"])
        if not texts:
            return {"translations": []}
        provider = self._get_ai()
        origin = params.get("sourceLang", "")
        prompt = system_prompt(
            params["targetLang"], origin, params.get("context", ""), self._instructions
        )
        protected = [
            protect_text(text, params.get("protect", ()), "llm", markup=False)
            for text in texts
        ]
        output = list(texts)
        for start in range(0, len(texts), self._batch_size):
            indices = list(range(start, min(start + self._batch_size, len(texts))))
            await self._translate(provider, protected, indices, output, prompt)
        self._characters += sum(map(char_count, texts))
        results: list[TranslatedText] = [
            {"text": text, "detectedSourceLang": origin} for text in output
        ]
        return {"translations": results}

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        return language_catalog()

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}
