"""Classification and whole-sentence summaries backed by the active AI bond."""

import json
import re
from math import floor, isfinite

from molecule_api.ai import AI, AIProvider, ChatMessage, ChatParams, TokenUsage
from molecule_api.ai_text_tasks import (
    ClassifyInput,
    ClassifyResult,
    LabelScore,
    SummarizeInput,
    SummarizeResult,
)
from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_number
from molecule_api.i18n import I18n
from molecule_api.js_values import js_string
from molecule_api.structured_chat import complete_chat, first_chat_object

_EXTRA_TERMINAL_PUNCT = "\u3002\uff01\uff1f\u0964\u061f"
_EXTRA_CLOSING_CHARS = "\u201d\u2019\u300d\u300f\u3011\uff09"
_ENDERS = rf"""[.!?{_EXTRA_TERMINAL_PUNCT}]["')\]{_EXTRA_CLOSING_CHARS}]*"""
_NON_TERMINAL_ABBREVIATION = re.compile(
    r"(?:^|[\s(])(?:(?:[Ee]\.[Gg]|[Ii]\.[Ee]|[Vv][Ss])|(?:Dr|Mr|Mrs|Ms|Prof))\.$"
)
_SENTENCE_SPLIT = re.compile(rf"({_ENDERS})\s+")
_COMPLETE = re.compile(rf"{_ENDERS}$")
_TRAILING = re.compile(rf"""[.!?"')\]{_EXTRA_TERMINAL_PUNCT}{_EXTRA_CLOSING_CHARS}]+$""")
_FUNCTION_WORDS = frozenset(
    [
        "a",
        "an",
        "the",
        "and",
        "or",
        "but",
        "nor",
        "of",
        "to",
        "in",
        "on",
        "at",
        "by",
        "for",
        "with",
        "from",
        "into",
        "onto",
        "as",
        "than",
        "that",
        "which",
        "who",
        "whose",
        "whom",
        "is",
        "are",
        "was",
        "were",
        "be",
        "been",
        "its",
        "their",
        "his",
        "her",
        "our",
        "your",
        "my",
        "each",
        "every",
        "this",
        "these",
        "those",
        "so",
        "if",
        "then",
    ]
)


class _RegistryChat:
    def __init__(self, bonds: BondRegistry | None = None) -> None:
        self._bonds = bonds

    def set_default_text_task_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _registry(self) -> BondRegistry:
        if self._bonds is None:
            raise LookupError("No AI bond registry is available for this text task")
        return self._bonds

    def _resolve(self, name: str | None) -> AIProvider:
        ai = AI(self._registry())
        if not name:
            return ai.require_provider()
        provider = ai.get_provider_by_name(name)
        if provider is None:
            raise LookupError(f"AI provider {name!r} is not bonded")
        return provider


def _score(value: object) -> float:
    if isinstance(value, bool):
        return float(value)
    score = parse_config_number(js_string(value))
    if score is None or not isfinite(score):
        return 0.0
    return max(0.0, min(1.0, score))


class LlmClassification(_RegistryChat):
    name = "llm"

    async def classify(self, data: ClassifyInput) -> ClassifyResult:
        translate = I18n(self._bonds or BondRegistry()).translate
        labels = data.get("labels")
        if not isinstance(labels, list) or not labels:
            raise ValueError(
                translate(
                    "ai-classification.error.noLabels",
                    default="classify() requires a non-empty `labels` array of candidate labels.",
                )
            )
        ai = AI(self._registry())
        if name := data.get("provider"):
            provider = ai.get_provider_by_name(name)
            if provider is None:
                raise LookupError(
                    translate(
                        "ai-classification.error.aiProviderNotFound",
                        {"name": name},
                        default='AI provider "{{name}}" is not bonded. Bond it before classifying.',
                    )
                )
        else:
            provider = ai.require_provider()
        choice = (
            "Multiple labels may apply; score each label independently."
            if data.get("multiLabel")
            else "Exactly one label best applies; give the single best label the highest score."
        )
        guidance = data.get("instructions")
        system = "\n".join(
            filter(
                None,
                (
                    "You are a strict text classifier.",
                    "Classify the text against ONLY the provided candidate labels — never invent new labels.",
                    choice,
                    f"Additional guidance: {guidance}" if guidance else "",
                    'Respond with ONLY a JSON object of the form {"scores": {"<label>": <number between 0 and 1>, ...}} that includes EVERY candidate label. No preamble, no explanation, no code fences.',
                ),
            )
        )
        candidates = json.dumps(labels, ensure_ascii=False, separators=(",", ":"))
        params: ChatParams = {
            "system": system,
            "messages": [
                {
                    "role": "user",
                    "content": f"Candidate labels: {candidates}\n\nText to classify:\n{data['text']}",
                }
            ],
            "temperature": 0,
        }
        if "model" in data:
            params["model"] = data["model"]
        if "signal" in data:
            params["signal"] = data["signal"]
        text, usage = await complete_chat(provider, params)
        value = first_chat_object(text)
        scores = value.get("scores") if isinstance(value, dict) else None
        if not isinstance(scores, dict):
            raise TypeError(
                translate(
                    "ai-classification.error.parseFailed",
                    {"snippet": "[redacted]"},
                    default=(
                        "AI classification could not parse a JSON scores object "
                        "from the model output: {{snippet}}"
                    ),
                )
            )
        ordered: list[LabelScore] = [
            {"label": label, "score": _score(scores.get(label))} for label in labels
        ]
        ordered.sort(key=lambda item: item["score"], reverse=True)
        result: ClassifyResult = {"labels": ordered, "top": ordered[0]["label"]}
        if usage is not None:
            result["usage"] = usage
        return result


def count_words(text: str) -> int:
    return len(text.split())


def clean_summary(raw: str) -> str:
    summary = re.sub(
        r"<think(?:ing)?>.*?</think(?:ing)?>", "", raw, flags=re.IGNORECASE | re.DOTALL
    )
    summary = " ".join(summary.split())
    summary = re.sub(
        r"^(?:\*\*)?(?:tl;?\s?dr|summary)(?:\*\*)?\s*[:\-–—]\s*",
        "",
        summary,
        flags=re.IGNORECASE,
    )
    summary = re.sub(r"""^(\*\*|__|["“'‘])+|(\*\*|__|["”'’])+$""", "", summary)
    summary = re.sub(r"`([^`]*)`", r"\1", summary)
    summary = re.sub(r"\*\*([^*]+)\*\*", r"\1", summary)
    summary = re.sub(r"__([^_]+)__", r"\1", summary)
    summary = re.sub(
        r"(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)", r"\1\2", summary
    )
    return re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", summary).replace("`", "").strip()


def _segment_sentences(text: str) -> list[str]:
    raw_parts: list[str] = []
    start = 0
    for boundary in _SENTENCE_SPLIT.finditer(text):
        raw_parts.append(text[start : boundary.end(1)])
        start = boundary.end()
    if start < len(text):
        raw_parts.append(text[start:])
    merged: list[str] = []
    for part in raw_parts:
        trimmed = part.strip()
        if not trimmed:
            continue
        if merged and _NON_TERMINAL_ABBREVIATION.search(merged[-1]):
            merged[-1] = f"{merged[-1]} {trimmed}"
        else:
            merged.append(trimmed)
    return merged


def first_sentences(text: str, maximum: int) -> str:
    if not text.strip() or maximum <= 0:
        return ""
    parts = _segment_sentences(text)
    out: list[str] = []
    for part in parts:
        if not _COMPLETE.search(part) or len(out) == maximum:
            break
        out.append(part)
    return " ".join(out)


def meets_cap(text: str, maximum: int | None = None) -> bool:
    if not _COMPLETE.search(text) or (maximum and count_words(text) > maximum):
        return False
    words = _TRAILING.sub("", text).lower().split()
    return bool(words and words[-1] not in _FUNCTION_WORDS)


def _add_usage(
    previous: TokenUsage | None, current: TokenUsage | None
) -> TokenUsage | None:
    if previous is None or current is None:
        return previous or current
    return {
        **previous,
        "inputTokens": previous["inputTokens"] + current["inputTokens"],
        "outputTokens": previous["outputTokens"] + current["outputTokens"],
    }


class LlmSummarization(_RegistryChat):
    name = "llm"

    def __init__(
        self,
        bonds: BondRegistry | None = None,
        *,
        ai_provider: AIProvider | str | None = None,
        model: str | None = None,
    ) -> None:
        super().__init__(bonds)
        self._ai_provider, self._model = ai_provider, model

    async def summarize(self, data: SummarizeInput) -> SummarizeResult:
        configured = self._ai_provider
        provider = (
            self._resolve(data.get("provider", configured))
            if configured is None or isinstance(configured, str)
            else configured
        )
        messages: list[ChatMessage] = [{"role": "user", "content": data["text"]}]
        params: ChatParams = {"messages": messages}
        model = data.get("model", self._model)
        if model is not None:
            params["model"] = model
        if "signal" in data:
            params["signal"] = data["signal"]
        style = data.get("format", "paragraph")
        sentences = data.get("sentences", 1 if style == "tldr" else 0)
        if data.get("maxWords") or sentences:
            return await self._capped(provider, params, messages, data, sentences or 1)
        shape = {
            "paragraph": "a concise paragraph",
            "bullets": "a concise bulleted list",
            "tldr": "a single-sentence TL;DR",
        }[style]
        system = [
            f"You are an expert summarizer. Produce {shape} summary of the user's text."
        ]
        if data.get("maxLength", 0) > 0:
            system.append(f"Keep it to roughly {data['maxLength']} words max.")
        if data.get("focus"):
            system.append(f"Focus on: {data['focus']}")
        system.append(
            "Return only the summary, with no preamble, labels, or commentary."
        )
        text, usage = await complete_chat(
            provider, {**params, "system": "\n".join(system)}
        )
        result: SummarizeResult = {"summary": text.strip()}
        if usage is not None:
            result["usage"] = usage
        return result

    async def _capped(
        self,
        provider: AIProvider,
        params: ChatParams,
        messages: list[ChatMessage],
        data: SummarizeInput,
        sentences: int,
    ) -> SummarizeResult:
        cap, attempts = data.get("maxWords"), max(1, data.get("attempts", 3))
        shape = "one sentence" if sentences == 1 else f"at most {sentences} sentences"
        target = (
            f" of about {max(5, floor(cap * 0.7 + 0.5))} words (never more than {cap})"
            if cap
            else ""
        )
        system = [
            f"Summarize the user's text in {shape}{target}, stating what the text does or says."
        ]
        if data.get("focus"):
            system.append(f"Focus on: {data['focus']}")
        system.append(
            "Reply with the summary only: no preamble, no label, no quotes, no markdown."
        )
        params["system"] = "\n".join(system)
        params["maxTokens"] = max(2048, (cap if cap is not None else 60) * 16)
        candidates = []
        usage = None
        for attempt in range(1, attempts + 1):
            text, sampled = await complete_chat(provider, params)
            usage = _add_usage(usage, sampled)
            cleaned = clean_summary(text)
            kept = first_sentences(cleaned, sentences)
            if kept:
                candidates.append(kept)
            if meets_cap(kept, cap):
                return _summary_result(kept, True, attempt, usage)
            messages.append({"role": "assistant", "content": cleaned or "(no answer)"})
            length = f" of at most {cap} words" if cap else ""
            reply = (
                f"That is {count_words(kept)} words. Rewrite it as {shape}{length}, ending with a full stop. Reply with the summary only."
                if kept
                else f"Reply with the summary only, as {shape}{length}."
            )
            messages.append({"role": "user", "content": reply})
        for candidate in candidates:
            first = first_sentences(candidate, 1)
            if meets_cap(first, cap):
                return _summary_result(first, True, attempts, usage)
        if not candidates:
            raise ValueError(
                f"The AI provider returned no usable summary after {attempts} attempts"
            )
        return _summary_result(min(candidates, key=count_words), False, attempts, usage)


def _summary_result(
    summary: str,
    within_cap: bool,
    attempts: int,
    usage: TokenUsage | None,
) -> SummarizeResult:
    result: SummarizeResult = {
        "summary": summary,
        "withinCap": within_cap,
        "attempts": attempts,
    }
    if usage is not None:
        result["usage"] = usage
    return result
