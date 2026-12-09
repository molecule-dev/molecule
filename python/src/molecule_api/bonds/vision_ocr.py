"""Vision-chat OCR and the fixed-task TeleOCR adapter."""

import os
import re
from base64 import b64encode

from molecule_api.ai import AI, AIProvider, ChatParams
from molecule_api.bond import BondRegistry
from molecule_api.js_values import js_trim
from molecule_api.ocr import OcrInput, OcrOptions, OcrResult, single_page

DEFAULT_TELEOCR_MODEL = "StarDoc-AI/TeleOCR"
DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS = 4096
TELEOCR_SYSTEM_PROMPT = "You are a helpful assistant."
TELEOCR_PROMPTS = {
    "text": "Please output the text content from the image.",
    "table": "This is the image of a table. Please output the table in OTSL format.",
    "formula": "Please write out the expression of the formula in the image using LaTeX format.",
    "code": "The image contains a code snippet, please output the parsing result.",
    "layout": "Analyze the image layout.",
    "distortedLayout": "\nMulti-point Layout Segmentation Analysis.",
    "scientificFigure": "This is a scientific figure. Please extract the table implied by this figure.",
}
TELEOCR_LAYOUT_IMAGE_SIZE = 1036

_OCR_PROMPT = """You are an OCR engine. Transcribe EXACTLY the text visible in the image.
- Output only recognized text: no commentary, no markdown fences, no preamble.
- Preserve reading order (top to bottom, left to right) and original line breaks.
- Transcribe text in its original language and script; do not translate.
- Illegible text becomes a single "?" per unreadable word — never guess a plausible reading.
- If the image contains no text, return an empty response."""
_FENCED_TEXT = re.compile(r"^```[A-Za-z]*\n(.*?)\n```$", re.DOTALL)


class OcrModelError(RuntimeError):
    def __init__(self, message: str, error_key: str | None = None) -> None:
        super().__init__(message)
        self.error_key = error_key


class TeleOcrTruncatedError(OcrModelError):
    def __init__(self, partial_text: str, max_output_tokens: int) -> None:
        super().__init__(
            f"TeleOCR output reached the {max_output_tokens}-token limit; the transcription is truncated."
        )
        self.partial_text, self.max_output_tokens = partial_text, max_output_tokens


class _VisionChat:
    def __init__(
        self,
        bonds: BondRegistry | None = None,
        *,
        ai: AIProvider | None = None,
    ) -> None:
        self._bonds, self._provider = bonds, ai

    def set_default_text_task_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    async def _transcribe(self, params: ChatParams) -> tuple[str, int]:
        provider = self._provider
        if provider is None:
            if self._bonds is None:
                raise LookupError("A bond registry is required for vision OCR")
            provider = AI(self._bonds).require_provider()
        parts = []
        maximum = 0
        async for event in provider.chat(params):
            if event["type"] == "text":
                parts.append(event["content"])
            elif event["type"] in {"usage", "done"} and (usage := event.get("usage")):
                maximum = max(maximum, usage["outputTokens"])
            elif event["type"] == "error":
                raise OcrModelError(
                    "The OCR model returned an error", event.get("errorKey")
                )
        return js_trim("".join(parts)), maximum


def _image_prompt(
    data: OcrInput,
    system: str,
    request: str,
    max_tokens: int,
) -> ChatParams:
    return {
        "system": system,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "mediaType": data["mimeType"],
                        "data": b64encode(data["data"]).decode("ascii"),
                    },
                    {"type": "text", "text": request},
                ],
            }
        ],
        "maxTokens": max_tokens,
    }


class LlmOCR(_VisionChat):
    name = "llm"

    def __init__(
        self,
        bonds: BondRegistry | None = None,
        *,
        ai: AIProvider | None = None,
        model: str | None = None,
        language: str | None = None,
        instructions: str | None = None,
        temperature: float | None = None,
        max_output_tokens: int | None = None,
    ) -> None:
        super().__init__(bonds, ai=ai)
        self._model, self._language, self._instructions = model, language, instructions
        self._temperature, self._max_output_tokens = temperature, max_output_tokens

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        language = (options or {}).get("language")
        if language is None:
            language = self._language
        request = "Transcribe all text in this image."
        if language:
            request += f' The text is expected to be in "{language}" — transcribe it in that language.'
        system = _OCR_PROMPT
        if self._instructions:
            system += "\n- " + self._instructions
        cap = self._max_output_tokens
        if cap is None:
            cap = max(1024, min(32_000, (len(data["data"]) + 1) // 2))
        params = _image_prompt(data, system, request, cap)
        if self._model:
            params["model"] = self._model
        if self._temperature is not None:
            params["temperature"] = self._temperature
        text, _ = await self._transcribe(params)
        fenced = _FENCED_TEXT.match(text)
        return single_page(fenced[1] if fenced else text)


class TeleOCR(_VisionChat):
    name = "teleocr"

    def __init__(
        self,
        bonds: BondRegistry | None = None,
        *,
        ai: AIProvider | None = None,
        model: str | None = None,
        max_output_tokens: int = DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS,
    ) -> None:
        super().__init__(bonds, ai=ai)
        self._model, self._max_output_tokens = model, max_output_tokens

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        params = _image_prompt(
            data,
            TELEOCR_SYSTEM_PROMPT,
            TELEOCR_PROMPTS["text"],
            self._max_output_tokens,
        )
        params["model"] = (
            self._model
            if self._model is not None
            else os.getenv("TELEOCR_MODEL") or DEFAULT_TELEOCR_MODEL
        )
        params["temperature"] = 0
        text, spent = await self._transcribe(params)
        if spent >= self._max_output_tokens:
            raise TeleOcrTruncatedError(text, self._max_output_tokens)
        return single_page(text)
