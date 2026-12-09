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
from molecule_api.bonds.translation_languages import language_catalog, language_name
from molecule_api.bonds.translation_wire import (
    ProtectedText,
    char_count,
    protect_text,
    texts_of,
)


def system_prompt(
    target: str, source: str = "", context: str = "", instructions: str = ""
) -> str:
    origin = language_name(source) if source else "the source language (detect it)"
    heading = f'You are a professional software localizer. Translate every string from {origin} into {language_name(target)} (language code "{target}").'
    lines = [
        heading,
        'The input is a JSON object {"strings": [...]}. Answer with ONLY a JSON object {"translations": [...]} holding exactly one translation per input string, in the same order — no commentary, no code fences.',
        "Rules:",
        "- Tokens like ⟦0⟧ are placeholders for values filled in later. Copy each one exactly, once. You may move a token to where the grammar of the target language needs it. Never translate, renumber, drop or add a token.",
        r"- Keep literal escape sequences such as \n exactly as written, and keep any leading or trailing spaces.",
        "- These are short user-interface texts: buttons, labels, messages. Use the wording a native app in that language would use, and match the tone and length of the source.",
        "- Keep product names, brand names, code, file names and URLs unchanged.",
        "- If a string is already in the target language, or cannot be translated (a number, a symbol), return it unchanged.",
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
        temperature: float | None = None,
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
            "maxTokens": max(1024, sum(map(char_count, strings)) * 4),
        }
        if self._temperature is not None:
            request["temperature"] = self._temperature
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
        output: list[str | None],
        prompt: str,
    ) -> None:
        if not indices:
            return
        result = await self._ask(
            provider, [inputs[index].masked for index in indices], prompt
        )
        pending = []
        for position, index in enumerate(indices):
            if result is None:
                pending.append(index)
                continue
            translated = result[position]
            output[index] = inputs[index].restore(translated)
            if not inputs[index].intact(translated):
                pending.append(index)
        if not pending:
            return
        if len(indices) == 1:
            index = indices[0]
            result = await self._ask(provider, [inputs[index].masked], prompt)
            if result is not None:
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
        output: list[str | None] = [None] * len(texts)
        for start in range(0, len(texts), self._batch_size):
            indices = list(range(start, min(start + self._batch_size, len(texts))))
            await self._translate(provider, protected, indices, output, prompt)
        self._characters += sum(map(char_count, texts))
        results: list[TranslatedText] = [
            {
                "text": text if text is not None else item.masked,
                "detectedSourceLang": origin,
            }
            for text, item in zip(output, protected, strict=True)
        ]
        return {"translations": results}

    async def get_supported_languages(
        self, type: LanguageType | None = None
    ) -> list[SupportedLanguage]:
        return language_catalog()

    async def get_usage(self) -> TranslationUsage:
        return {"characterCount": self._characters, "characterLimit": float("inf")}
