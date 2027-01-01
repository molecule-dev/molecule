"""Classification and whole-sentence summaries backed by the active AI bond."""

import json
import re
from math import floor, isfinite

from molecule_api.ai import AI, AIProvider, ChatMessage, ChatParams, TokenUsage
from molecule_api.ai_text_tasks import (
    ClassifyInput,
    ClassifyResult,
    LabelScore,
    SummarizeConstraints,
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


def count_characters(text: str) -> int:
    return len(text.strip())


def _normalize_positive_int(value: int | float | None) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not isfinite(value) or value <= 0:
        return None
    return floor(value)


def resolve_effective_constraints(data: SummarizeInput) -> SummarizeConstraints:
    max_length = _normalize_positive_int(data.get("maxLength"))
    max_words = _normalize_positive_int(data.get("maxWords"))
    max_characters = _normalize_positive_int(data.get("maxCharacters"))
    explicit_sentences = _normalize_positive_int(data.get("sentences"))
    has_hard_cap = bool(
        max_words or max_characters or explicit_sentences or data.get("format") == "tldr"
    )
    sentences = (explicit_sentences or 1) if has_hard_cap else None
    raw_attempts = data.get("attempts")
    if has_hard_cap:
        if (
            not isinstance(raw_attempts, bool)
            and isinstance(raw_attempts, (int, float))
            and isfinite(raw_attempts)
        ):
            max_attempts = max(1, floor(raw_attempts))
        else:
            max_attempts = 3
    else:
        max_attempts = 1
    constraints: SummarizeConstraints = {"maxAttempts": max_attempts}
    if max_length is not None:
        constraints["maxLength"] = max_length
    if max_words is not None:
        constraints["maxWords"] = max_words
    if max_characters is not None:
        constraints["maxCharacters"] = max_characters
    if sentences is not None:
        constraints["sentences"] = sentences
    return constraints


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


def meets_cap(
    text: str,
    maximum: int | None = None,
    max_characters: int | None = None,
) -> bool:
    if not _COMPLETE.search(text):
        return False
    if maximum and count_words(text) > maximum:
        return False
    if max_characters and count_characters(text) > max_characters:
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
        constraints = resolve_effective_constraints(data)
        if constraints.get("sentences") is not None:
            return await self._capped(
                provider,
                params,
                messages,
                data,
                constraints,
                model,
            )
        shape = {
            "paragraph": "a concise paragraph",
            "bullets": "a concise bulleted list",
            "tldr": "a single-sentence TL;DR",
        }[style]
        system = [
            f"You are an expert summarizer. Produce {shape} summary of the user's text."
        ]
        if constraints.get("maxLength", 0) > 0:
            system.append(
                f"Keep it to roughly {constraints['maxLength']} words max."
            )
        if data.get("focus"):
            system.append(f"Focus on: {data['focus']}")
        system.append(
            "Return only the summary, with no preamble, labels, or commentary."
        )
        system_prompt = "\n".join(system)
        text, usage = await complete_chat(
            provider, {**params, "system": system_prompt}
        )
        result: SummarizeResult = {
            "summary": text.strip(),
            "attempts": 1,
            "constraints": constraints,
            "prompt": system_prompt,
        }
        effective_model = model.strip() if isinstance(model, str) and model.strip() else None
        if effective_model:
            result["model"] = effective_model
        if usage is not None:
            result["usage"] = usage
        return result

    async def _capped(
        self,
        provider: AIProvider,
        params: ChatParams,
        messages: list[ChatMessage],
        data: SummarizeInput,
        constraints: SummarizeConstraints,
        model: str | None,
    ) -> SummarizeResult:
        cap = constraints.get("maxWords")
        char_cap = constraints.get("maxCharacters")
        sentences = constraints.get("sentences", 1)
        attempts = constraints["maxAttempts"]
        effective_model = model.strip() if isinstance(model, str) and model.strip() else None
        shape = "one sentence" if sentences == 1 else f"at most {sentences} sentences"
        cap_parts: list[str] = []
        if cap:
            cap_parts.append(
                f"about {max(5, floor(cap * 0.7 + 0.5))} words (never more than {cap})"
            )
        if char_cap:
            cap_parts.append(f"never more than {char_cap} characters")
        target = f" of {' and '.join(cap_parts)}" if cap_parts else ""
        retry_parts: list[str] = []
        if cap:
            retry_parts.append(f"at most {cap} words")
        if char_cap:
            retry_parts.append(f"at most {char_cap} characters")
        length = f" of {' and '.join(retry_parts)}" if retry_parts else ""
        system = [
            f"Summarize the user's text in {shape}{target}, stating what the text does or says."
        ]
        if data.get("focus"):
            system.append(f"Focus on: {data['focus']}")
        system.append(
            "Reply with the summary only: no preamble, no label, no quotes, no markdown."
        )
        system_prompt = "\n".join(system)
        params["system"] = system_prompt
        params["maxTokens"] = max(2048, (cap if cap is not None else 60) * 16)
        candidates: list[str] = []
        usage = None
        for attempt in range(1, attempts + 1):
            text, sampled = await complete_chat(provider, params)
            usage = _add_usage(usage, sampled)
            cleaned = clean_summary(text)
            kept = first_sentences(cleaned, sentences)
            if kept:
                candidates.append(kept)
            if meets_cap(kept, cap, char_cap):
                return _summary_result(
                    kept,
                    True,
                    attempt,
                    usage,
                    constraints,
                    effective_model,
                    system_prompt,
                )
            messages.append({"role": "assistant", "content": cleaned or "(no answer)"})
            if cap and char_cap:
                measured = (
                    f"{count_words(kept)} words and {count_characters(kept)} characters"
                )
            elif char_cap:
                measured = f"{count_characters(kept)} characters"
            else:
                measured = f"{count_words(kept)} words"
            reply = (
                f"That is {measured}. Rewrite it as {shape}{length}, ending with a full stop. Reply with the summary only."
                if kept
                else f"Reply with the summary only, as {shape}{length}."
            )
            messages.append({"role": "user", "content": reply})
        for candidate in candidates:
            for k in range(sentences - 1, 0, -1):
                prefix = first_sentences(candidate, k)
                if meets_cap(prefix, cap, char_cap):
                    return _summary_result(
                        prefix,
                        True,
                        attempts,
                        usage,
                        constraints,
                        effective_model,
                        system_prompt,
                    )
        if not candidates:
            raise ValueError(
                f"The AI provider returned no usable summary after {attempts} attempts"
            )
        best = min(
            candidates,
            key=lambda c: (
                (max(0, count_words(c) - cap) / cap if cap else 0.0)
                + (max(0, count_characters(c) - char_cap) / char_cap if char_cap else 0.0),
                count_characters(c),
                count_words(c),
            ),
        )
        return _summary_result(
            best, False, attempts, usage, constraints, effective_model, system_prompt
        )


def _summary_result(
    summary: str,
    within_cap: bool,
    attempts: int,
    usage: TokenUsage | None,
    constraints: SummarizeConstraints,
    model: str | None = None,
    prompt: str | None = None,
) -> SummarizeResult:
    result: SummarizeResult = {
        "summary": summary,
        "withinCap": within_cap,
        "attempts": attempts,
        "constraints": constraints,
    }
    if prompt is not None:
        result["prompt"] = prompt
    if model:
        result["model"] = model
    if usage is not None:
        result["usage"] = usage
    return result
