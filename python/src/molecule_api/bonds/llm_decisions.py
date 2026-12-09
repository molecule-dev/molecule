"""Translate typed decisions into a non-streaming AI completion."""

import json
import re
from collections.abc import Mapping

from molecule_api.ai import AI, AIProvider, ChatParams, ContentBlock
from molecule_api.ai_decisions import (
    DecideInput,
    DecideResult,
    DecisionAnswer,
    DecisionQuestion,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.systemone_decisions import (
    clamp_probability,
    from_wire_answer,
    with_signal,
)
from molecule_api.structured_chat import complete_chat, first_chat_object

_FENCE = re.compile(r"```(?:json)?\s*(.*?)```", re.IGNORECASE | re.DOTALL)
_SYSTEM = (
    "You answer typed questions about a piece of state with calibrated probabilities.\n"
    "Use ONLY the given option keys and level indexes. Probabilities within one question sum to 1.\n"
    "Respond with ONLY one JSON object mapping every question id to its answer object. No prose, no code fences."
)


def extract_json_object(raw: str) -> str | None:
    """Return the first balanced object text, preserving the model's JSON formatting."""
    fence = _FENCE.search(raw)
    text = fence[1] if fence else raw
    start = text.find("{")
    if start < 0:
        return None
    depth, quoted, escaped = 0, False, False
    for index in range(start, len(text)):
        character = text[index]
        if escaped:
            escaped = False
        elif quoted and character == "\\":
            escaped = True
        elif character == '"':
            quoted = not quoted
        elif not quoted and character == "{":
            depth += 1
        elif not quoted and character == "}":
            depth -= 1
            if depth == 0:
                return text[start : index + 1]
    return None


def _describe(name: str, question: DecisionQuestion) -> str:
    key = json.dumps(name, ensure_ascii=False)
    instruction = question["instructions"]
    if question["type"] == "choice":
        options = "\n".join(
            f"    - {json.dumps(label, ensure_ascii=False)}: {text}"
            for label, text in question["criteria"].items()
        )
        return (
            f"- {key} (pick exactly one option): {instruction}\n  Options:\n{options}\n"
            '  Answer: {"probabilities": {<every option key>: <0..1>}}'
        )
    if question["type"] == "score":
        levels = "\n".join(
            f"    {i}: {text}" for i, text in enumerate(question["criteria"])
        )
        return (
            f"- {key} (rate on an ordered scale, lowest first): {instruction}\n  Levels:\n{levels}\n"
            '  Answer: {"probabilities": [<one 0..1 per level, in order>]}'
        )
    criteria = question.get("criteria", {})
    meanings = "".join(
        f" {label} means: {meaning}."
        for label, meaning in (("Yes", criteria.get("yes")), ("No", criteria.get("no")))
        if meaning
    )
    return (
        f"- {key} (how likely is this statement true): {instruction}{meanings}\n"
        '  Answer: {"probability": <0..1>}'
    )


def _probability(value: object) -> float:
    if isinstance(value, (str, int, float)):
        try:
            return clamp_probability(float(value))
        except (ValueError, OverflowError):
            pass
    return 0.0


def _normalize(values: list[float]) -> list[float]:
    total = sum(values)
    return [value / total if total else 1 / len(values) for value in values]


def _answer(
    name: str, question: DecisionQuestion, raw: object, confidence: float | None
) -> DecisionAnswer:
    if not isinstance(raw, Mapping):
        raise TypeError(f"The decisions model returned no answer for {name!r}")
    values = raw.get("probabilities")
    if question["type"] == "choice":
        labels = list(question["criteria"])
        distribution = values if isinstance(values, Mapping) else {}
        normalized = _normalize(
            [_probability(distribution.get(label)) for label in labels]
        )
        wire: dict[str, object] = {
            "probabilities": dict(zip(labels, normalized, strict=True))
        }
    elif question["type"] == "score":
        count = len(question["criteria"])
        levels = values[:count] if isinstance(values, list) else []
        normalized = _normalize(
            [_probability(value) for value in levels] + [0.0] * (count - len(levels))
        )
        wire = {"probabilities": {str(i): value for i, value in enumerate(normalized)}}
    elif "probability" in raw:
        wire = {"noul": _probability(raw["probability"])}
    else:
        raise ValueError(f"The decisions model returned no probability for {name!r}")
    return from_wire_answer(name, question, wire, confidence)


class LlmDecisions:
    name = "llm"

    def __init__(
        self,
        bonds: BondRegistry | None = None,
        *,
        ai_provider: str | AIProvider | None = None,
        model: str | None = None,
        temperature: float | None = None,
    ) -> None:
        self._bonds = bonds
        self._provider = ai_provider
        self._model = model
        self._temperature = temperature

    def set_default_text_task_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _resolve_provider(self) -> AIProvider:
        if self._provider is not None and not isinstance(self._provider, str):
            return self._provider
        if self._bonds is None:
            raise LookupError("AI decisions require a Molecule AI provider")
        ai = AI(self._bonds)
        if self._provider is None:
            return ai.require_provider()
        provider = ai.get_provider_by_name(self._provider)
        if provider is None:
            raise LookupError(f"The AI provider {self._provider!r} is not bonded")
        return provider

    async def decide(self, input: DecideInput) -> DecideResult:
        state = input.get("state")
        questions = input.get("questions")
        if state is None or not questions:
            raise ValueError("AI decisions require a state and at least one question")
        text = (
            state
            if isinstance(state, str)
            else json.dumps(state, ensure_ascii=False, separators=(",", ":"))
        )
        images = input.get("images", [])
        parts = ["State:", text]
        if images:
            parts.extend(
                ("", f"The {len(images)} attached image(s) are part of the state.")
            )
        parts.extend(("", "Questions:"))
        parts.extend(_describe(name, question) for name, question in questions.items())
        prompt = "\n".join(parts)
        content: str | list[ContentBlock] = prompt
        if images:
            blocks: list[ContentBlock] = [
                {"type": "image", "mediaType": image["mimeType"], "data": image["data"]}
                for image in images
            ]
            blocks.append({"type": "text", "text": prompt})
            content = blocks
        params: ChatParams = {
            "system": _SYSTEM,
            "messages": [{"role": "user", "content": content}],
        }
        model = input.get("model", self._model)
        if model is not None:
            params["model"] = model
        if self._temperature is not None:
            params["temperature"] = self._temperature
        signal = input.get("signal")
        if signal is not None:
            params["signal"] = signal
        provider = self._resolve_provider()

        async def send():
            return await complete_chat(provider, params)

        raw, usage = await with_signal(send, signal)
        decoded = first_chat_object(raw)
        if not isinstance(decoded, Mapping):
            raise TypeError("The decisions model did not return a JSON answer object")
        result: DecideResult = {
            "answers": {
                name: _answer(
                    name, question, decoded.get(name), input.get("minConfidence")
                )
                for name, question in questions.items()
            }
        }
        if usage is not None:
            result["usage"] = {
                "inputTokens": usage["inputTokens"],
                "outputTokens": usage["outputTokens"],
            }
        return result
