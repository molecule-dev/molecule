"""Extract structured fields from document text through the app's AI bond."""

from collections.abc import Sequence
from typing import Literal, NotRequired, TypedDict

from molecule_api.bond import BondRegistry
from molecule_api.structured_chat import parse_chat_json, prompt_text


class ExtractionField(TypedDict):
    name: str
    description: str
    type: Literal["string", "number", "boolean", "date", "array", "object"]
    required: NotRequired[bool]


class ExtractionResult(TypedDict):
    data: dict[str, object]
    confidence: NotRequired[dict[str, float]]
    reasoning: NotRequired[str]


class ExtractFieldsOptions(TypedDict):
    text: str
    fields: Sequence[ExtractionField]
    context: NotRequired[str]
    model: NotRequired[str]
    temperature: NotRequired[float]


def missing_required_fields(
    result: ExtractionResult, fields: Sequence[ExtractionField]
) -> list[str]:
    data = result["data"]
    return [
        field["name"]
        for field in fields
        if field.get("required") and data.get(field["name"]) is None
    ]


class DocumentExtraction:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    async def extract_fields(self, options: ExtractFieldsOptions) -> ExtractionResult:
        context = options.get("context")
        context_line = f"Document context: {context}\n\n" if context else ""
        descriptions = []
        for field in options["fields"]:
            required = " (REQUIRED)" if field.get("required") else ""
            descriptions.append(
                f'- "{field["name"]}" ({field["type"]}){required}: {field["description"]}'
            )
        prompt = (
            "You are extracting structured data from a document.\n\n"
            f"{context_line}Extract the following fields. Return null for fields you cannot find.\n\n"
            "Fields to extract:\n" + "\n".join(descriptions) + "\n\n"
            "Respond with ONLY a JSON object in this shape:\n{\n"
            '  "data": { "<field_name>": <value or null>, ... },\n'
            '  "confidence": { "<field_name>": 0.0-1.0, ... },\n'
            '  "reasoning": "..."\n}\n\n'
            f"Document text:\n{options['text']}"
        )
        raw = await prompt_text(
            self._bonds, prompt, options.get("model"), options.get("temperature", 0)
        )
        parsed = parse_chat_json(raw)
        if not isinstance(parsed, dict) or not isinstance(
            data := parsed.get("data"), dict
        ):
            return {"data": {}, "reasoning": "AI returned malformed JSON"}
        result: ExtractionResult = {"data": data}
        if isinstance(confidence := parsed.get("confidence"), dict):
            result["confidence"] = {
                name: value
                for name, value in confidence.items()
                if type(value) in (int, float) and 0 <= value <= 1
            }
        if isinstance(reasoning := parsed.get("reasoning"), str):
            result["reasoning"] = reasoning
        return result
