"""Shared SystemOne HTTP transport and typed answer conversion."""

import asyncio
import inspect
import math
import os
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

import httpx

from molecule_api.ai_decisions import (
    DecideInput,
    DecideResult,
    DecisionAnswer,
    DecisionImage,
    DecisionQuestion,
)
from molecule_api.secrets import SecretDefinition

type HeaderFactory = Callable[[], Mapping[str, str] | Awaitable[Mapping[str, str]]]
_RETRYABLE = frozenset({429, 502, 503, 504, 529})


def to_wire_questions(
    questions: Mapping[str, DecisionQuestion],
) -> dict[str, dict[str, object]]:
    result: dict[str, dict[str, object]] = {}
    for name, question in questions.items():
        kind = question["type"]
        entry: dict[str, object] = {
            "type": kind,
            "instructions": question["instructions"],
        }
        match question["type"]:
            case "choice" | "score":
                entry["criteria"] = question["criteria"]
            case "yesNo":
                entry["type"] = "noul"
                criteria = _mapping(question.get("criteria"))
                directions = {
                    wire: value
                    for wire, value in (
                        ("true", criteria.get("yes")),
                        ("false", criteria.get("no")),
                    )
                    if value
                }
                if directions:
                    entry["criteria"] = directions
            case _:
                raise ValueError(f"Unknown AI decision kind for question {name!r}")
        result[name] = entry
    return result


def number(value: object) -> float | None:
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    ):
        return float(value)
    return None


def clamp_probability(value: object) -> float:
    return max(0.0, min(1.0, number(value) or 0.0))


def _mapping(value: object) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


def from_wire_answer(
    name: str,
    question: DecisionQuestion,
    wire: object,
    min_confidence: float | None = None,
) -> DecisionAnswer:
    if not isinstance(wire, Mapping):
        raise TypeError(f"The AI decisions provider returned no answer for {name!r}")
    probabilities = _mapping(wire.get("probabilities"))
    answer: DecisionAnswer
    if question["type"] == "choice":
        distribution = {
            label: clamp_probability(probabilities.get(label))
            for label in question["criteria"]
        }
        reported = wire.get("choice")
        choice = (
            reported
            if isinstance(reported, str) and reported in distribution
            else max(distribution, key=distribution.__getitem__, default="")
        )
        answer = {
            "type": "choice",
            "choice": choice,
            "probabilities": distribution,
            "confidence": distribution.get(choice, 0.0),
        }
    elif question["type"] == "score":
        levels = [
            clamp_probability(probabilities.get(str(index)))
            for index in range(len(question["criteria"]))
        ]
        level = max(range(len(levels)), key=levels.__getitem__, default=0)
        score = number(wire.get("score"))
        answer = {
            "type": "score",
            "score": score
            if score is not None
            else sum(i * p for i, p in enumerate(levels)),
            "level": level,
            "probabilities": levels,
            "confidence": levels[level] if levels else 0.0,
        }
    else:
        if number(wire.get("noul")) is None:
            raise ValueError(
                f"The AI decisions answer to {name!r} has no noul probability"
            )
        probability = clamp_probability(wire["noul"])
        answer = {
            "type": "yesNo",
            "probability": probability,
            "answer": probability >= 0.5,
            "confidence": max(probability, 1 - probability),
        }
    if min_confidence is not None:
        answer["lowConfidence"] = answer["confidence"] < min_confidence
    return answer


def from_wire_response(
    questions: Mapping[str, DecisionQuestion],
    wire: object,
    min_confidence: float | None = None,
) -> DecideResult:
    response = _mapping(wire)
    answers = _mapping(response.get("answers"))
    result: DecideResult = {
        "answers": {
            name: from_wire_answer(name, question, answers.get(name), min_confidence)
            for name, question in questions.items()
        }
    }
    if isinstance(model := response.get("model"), str):
        result["model"] = model
    if isinstance(usage := response.get("usage"), Mapping):
        result["usage"] = {
            "inputTokens": number(usage.get("input_tokens")) or 0.0,
            "outputTokens": number(usage.get("output_tokens")) or 0.0,
        }
    return result


class SystemOneError(RuntimeError):
    def __init__(self, provider: str, status: int) -> None:
        super().__init__(f"{provider} decision request failed (HTTP {status})")
        self.status = status


async def post_system_one(
    client: httpx.AsyncClient,
    url: str,
    body: Mapping[str, object],
    *,
    provider: str,
    api_key: str | None,
    headers: HeaderFactory | None,
    max_retries: int = 3,
) -> object:
    outgoing = {"content-type": "application/json"}
    if api_key:
        outgoing["authorization"] = f"Bearer {api_key}"
    if headers is not None:
        extra = headers()
        outgoing.update(await extra if inspect.isawaitable(extra) else extra)
    for attempt in range(max_retries + 1):
        response = await client.post(url, json=body, headers=outgoing)
        if response.is_success:
            return response.json()
        if response.status_code not in _RETRYABLE or attempt == max_retries:
            raise SystemOneError(provider, response.status_code)
        try:
            requested = float(response.headers.get("retry-after", "0"))
        except ValueError:
            requested = 0
        delay = (
            min(requested, 10.0) if 0 < requested < math.inf else 0.25 * (2**attempt)
        )
        await asyncio.sleep(delay)
    raise AssertionError("SystemOne retry loop terminated unexpectedly")


async def with_signal[T](
    wait: Callable[[], Awaitable[T]], signal: asyncio.Event | None
) -> T:
    if signal is None:
        return await wait()
    if signal.is_set():
        raise asyncio.CancelledError

    async def run() -> T:
        return await wait()

    task = asyncio.create_task(run())
    cancelled = asyncio.create_task(signal.wait())
    try:
        completed, _ = await asyncio.wait(
            (task, cancelled), return_when=asyncio.FIRST_COMPLETED
        )
        if cancelled in completed:
            raise asyncio.CancelledError
        return task.result()
    finally:
        task.cancel()
        cancelled.cancel()
        await asyncio.gather(task, cancelled, return_exceptions=True)


class SystemOneDecisions:
    name: str
    default_url: str
    url_variable: str
    key_variable: str
    default_model: str | None = None
    key_required = False
    endpoint = "/v1/systemone"
    default_max_options: int | None = None
    default_timeout_ms: float | None = None

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        max_options: int | None = None,
        timeout_ms: float | None = None,
        headers: HeaderFactory | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.base_url = (
            base_url or os.getenv(self.url_variable) or self.default_url
        ).rstrip("/")
        self.api_key = api_key if api_key is not None else os.getenv(self.key_variable)
        self.model = model if model is not None else self.default_model
        self.max_options = (
            max_options if max_options is not None else self.default_max_options
        )
        self.timeout_ms = (
            timeout_ms if timeout_ms is not None else self.default_timeout_ms
        )
        self.headers = headers
        self.client = client

    def _validate_questions(self, questions: Mapping[str, DecisionQuestion]) -> None:
        if self.max_options is None:
            return
        for name, question in questions.items():
            if (
                question["type"] != "yesNo"
                and not 1 <= len(question["criteria"]) <= self.max_options
            ):
                raise ValueError(
                    f"{self.name} question {name!r} must have 1–{self.max_options} options"
                )

    def _images(self, images: list[DecisionImage]) -> list[object]:
        if images:
            raise ValueError(f"{self.name} decisions support text inputs only")
        return []

    def _request_model(self, input: DecideInput) -> str | None:
        return input.get("model", self.model)

    def _destination(self) -> tuple[str, str | None]:
        if self.key_required and not self.api_key:
            raise ValueError(f"{self.key_variable} is not configured")
        return self.base_url + self.endpoint, self.api_key

    async def decide(self, input: DecideInput) -> DecideResult:
        if input.get("state") is None:
            raise ValueError("AI decisions require a state")
        questions = input.get("questions")
        if not questions:
            raise ValueError("AI decisions require at least one question")
        self._validate_questions(questions)
        images = self._images(input.get("images", []))
        body: dict[str, object] = {
            "state": input["state"],
            "questions": to_wire_questions(questions),
        }
        if model := self._request_model(input):
            body["model"] = model
        if images:
            body["images"] = images
        url, api_key = self._destination()

        async def send() -> object:
            if self.client is not None:
                return await post_system_one(
                    self.client,
                    url,
                    body,
                    provider=self.name,
                    api_key=api_key,
                    headers=self.headers,
                )
            async with httpx.AsyncClient(
                timeout=None if self.timeout_ms is not None else 60
            ) as client:
                return await post_system_one(
                    client,
                    url,
                    body,
                    provider=self.name,
                    api_key=api_key,
                    headers=self.headers,
                )

        timeout = self.timeout_ms / 1000 if self.timeout_ms is not None else None
        async with asyncio.timeout(timeout):
            response = await with_signal(send, input.get("signal"))
        return from_wire_response(questions, response, input.get("minConfidence"))


class JevDecisions(SystemOneDecisions):
    name = "jev"
    default_url = "https://api.typesafe.ai"
    url_variable = "TYPESAFE_BASE_URL"
    key_variable = "TYPESAFE_API_KEY"
    default_model = "jev-latest"
    key_required = True
    secret_definitions = (
        SecretDefinition(
            key_variable,
            "TypeSafe API key for the hosted Jev endpoint.",
            help_url="https://docs.typesafe.ai/api",
            example="ts-...",
        ),
    )


def _self_hosted_secrets(
    service: str, url_key: str, token_key: str, default_url: str, docs: str
) -> tuple[SecretDefinition, SecretDefinition]:
    return (
        SecretDefinition(
            url_key,
            f"{service} server URL.",
            required=False,
            help_url=docs,
            example=default_url,
        ),
        SecretDefinition(
            token_key,
            f"Optional bearer token for {service}.",
            required=False,
            help_url=docs,
        ),
    )


class LayaDecisions(SystemOneDecisions):
    name = "laya"
    default_url = "http://localhost:8000"
    url_variable = "LAYA_URL"
    key_variable = "LAYA_API_KEY"
    secret_definitions = _self_hosted_secrets(
        "Laya",
        url_variable,
        key_variable,
        default_url,
        "https://github.com/NandhaKishorM/laya/blob/main/docs/http-api.md",
    )


class KevDecisions(SystemOneDecisions):
    name = "kev"
    default_url = "http://localhost:8008"
    url_variable = "KEV_URL"
    key_variable = "KEV_API_KEY"
    default_model = "kev-latest"
    default_max_options = 255
    default_timeout_ms = 120_000
    secret_definitions = _self_hosted_secrets(
        "Kev",
        url_variable,
        key_variable,
        default_url,
        "https://github.com/jaredpalmer/kev#readme",
    )

    def _request_model(self, input: DecideInput) -> str | None:
        return input.get("model") or self.model or self.default_model


_WEB_IMAGE_TYPES = frozenset({"image/png", "image/jpeg", "image/webp"})


class JeffDecisions(SystemOneDecisions):
    name = "jeff"
    default_url = "http://localhost:8000"
    url_variable = "JEFF_URL"
    key_variable = "JEFF_API_KEY"
    default_model = "jeff-latest"
    default_max_options = 26
    secret_definitions = _self_hosted_secrets(
        "Jeff",
        url_variable,
        key_variable,
        default_url,
        "https://github.com/firelex/jeff#readme",
    )

    def _validate_questions(self, questions: Mapping[str, DecisionQuestion]) -> None:
        for name, question in questions.items():
            if question["type"] == "choice" and not 1 <= len(question["criteria"]) <= (
                self.max_options
                if self.max_options is not None
                else self.default_max_options
            ):
                raise ValueError(
                    f"Jeff question {name!r} has an unsupported number of choices"
                )
            if question["type"] == "score" and not 2 <= len(question["criteria"]) <= 10:
                raise ValueError(f"Jeff question {name!r} must have 2–10 score levels")

    def _images(self, images: list[DecisionImage]) -> list[object]:
        if len(images) > 4:
            raise ValueError("Jeff supports at most four images per request")
        return [
            f"data:{image['mimeType']};base64,{image['data']}"
            for image in _check_image_types(images, _WEB_IMAGE_TYPES, self.name)
        ]

    def _request_model(self, input: DecideInput) -> str | None:
        return input.get("model") or self.model or self.default_model


def _check_image_types(
    images: list[DecisionImage], allowed: frozenset[str], provider: str
) -> list[DecisionImage]:
    for image in images:
        if image["mimeType"] not in allowed:
            raise ValueError(f"{provider} decisions received an unsupported image type")
    return images


class InternDecision(SystemOneDecisions):
    name = "intern-decision"
    default_url = "http://127.0.0.1:7860"
    url_variable = "INTERN_DECISION_URL"
    key_variable = "INTERN_DECISION_API_KEY"
    endpoint = "/v1/decisions"
    default_max_options = 62
    secret_definitions = _self_hosted_secrets(
        "Intern-Decision",
        url_variable,
        key_variable,
        default_url,
        "https://github.com/internlm/Intern-Decision#readme",
    )

    def _validate_questions(self, questions: Mapping[str, DecisionQuestion]) -> None:
        if len(questions) > 16:
            raise ValueError(
                "Intern-Decision supports at most 16 questions per request"
            )
        super()._validate_questions(questions)

    def _images(self, images: list[DecisionImage]) -> list[object]:
        if len(images) > 8:
            raise ValueError(
                "Intern-Decision supports at most eight images per request"
            )
        total = 0
        encoded: list[object] = []
        for image in _check_image_types(
            images, _WEB_IMAGE_TYPES | {"image/gif"}, self.name
        ):
            content = "".join(image["data"].split())
            size = len(content) * 3 // 4 - (len(content) - len(content.rstrip("=")))
            if not 1 <= size <= 12 * 1024 * 1024:
                raise ValueError(
                    "Intern-Decision images must be between one byte and 12 MiB"
                )
            total += size
            encoded.append({"type": image["mimeType"], "data": image["data"]})
        if total > 32 * 1024 * 1024:
            raise ValueError("Intern-Decision images exceed the 32 MiB combined limit")
        return encoded

    def _request_model(self, input: DecideInput) -> None:
        return None


class LiquidD1Decisions(SystemOneDecisions):
    name = "liquid-d1"
    default_url = "https://api.liquid.ai"
    url_variable = "LIQUID_BASE_URL"
    key_variable = "LIQUID_API_KEY"
    default_model = "d1"
    default_timeout_ms = 30_000
    secret_definitions = (
        SecretDefinition(
            key_variable,
            "API key for hosted Liquid d1 decisions.",
            required=False,
            help_url="https://console.liquid.ai",
            example="liquid_...",
        ),
        SecretDefinition(
            url_variable,
            "Base URL for a hosted Liquid gateway.",
            required=False,
            help_url="https://docs.liquid.ai/lfm/models/d1",
            example=default_url,
        ),
        SecretDefinition(
            "LIQUID_DECISIONS_URL",
            "Base URL for a self-hosted d1 decisions endpoint.",
            required=False,
            help_url="https://docs.liquid.ai/lfm/models/d1-3b",
            example="http://127.0.0.1:8080",
        ),
    )

    def __init__(
        self,
        *,
        base_url: str | None = None,
        decisions_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        timeout_ms: float | None = None,
        headers: HeaderFactory | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(
            model=model, timeout_ms=timeout_ms, headers=headers, client=client
        )
        self._url_override = base_url
        self._decisions_url = decisions_url
        self._key_override = api_key

    def _destination(self) -> tuple[str, str | None]:
        key = (
            self._key_override
            if self._key_override is not None
            else os.getenv(self.key_variable)
        )
        local = self._decisions_url or os.getenv("LIQUID_DECISIONS_URL")
        if local:
            return local.rstrip("/") + "/v1/systemone", key
        if not key:
            raise ValueError("LIQUID_API_KEY is not configured for hosted decisions")
        base = self._url_override or os.getenv(self.url_variable) or self.default_url
        return base.rstrip("/") + "/decisions/v1/systemone", key

    def _validate_questions(self, questions: Mapping[str, DecisionQuestion]) -> None:
        for name, question in questions.items():
            if question["type"] == "score" and not 2 <= len(question["criteria"]) <= 10:
                raise ValueError(
                    f"Liquid d1 question {name!r} must have 2–10 score levels"
                )

    def _images(self, images: list[DecisionImage]) -> list[object]:
        if len(images) > 8:
            raise ValueError("Liquid d1 supports at most eight images per request")
        encoded: list[object] = []
        for image in _check_image_types(
            images, _WEB_IMAGE_TYPES | {"image/gif"}, self.name
        ):
            if not image["data"]:
                raise ValueError("Liquid d1 image data must be raw base64")
            encoded.append({"content_type": image["mimeType"], "base64": image["data"]})
        return encoded

    def _request_model(self, input: DecideInput) -> str | None:
        model = super()._request_model(input)
        if model == "d1:free" and input.get("images"):
            raise ValueError("The d1:free model accepts text inputs only")
        return model
