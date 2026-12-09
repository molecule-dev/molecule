"""The shared AI model catalog, selection rules, and time-sensitive pricing."""

import json
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta
from importlib.resources import files
from typing import Any

from fastapi import APIRouter, Request, Response

from molecule_api.bond import BondRegistry
from molecule_api.http import json_response
from molecule_api.session import Sessions

type ModelDefinition = dict[str, Any]
type ModelTokenRates = dict[str, float]

_RATE_FIELDS = (
    "inputPricePerMTok",
    "outputPricePerMTok",
    "cacheReadPricePerMTok",
    "cacheWritePricePerMTok",
)


MODELS: tuple[ModelDefinition, ...] = tuple(
    json.loads(
        files("molecule_api")
        .joinpath("ai_model_catalog.json")
        .read_text(encoding="utf-8")
    )
)
_BY_ID = {model["id"]: model for model in MODELS}


def is_selectable_model(model: ModelDefinition) -> bool:
    return not (model.get("disabled") or model.get("supersededBy"))


MODEL_IDS = frozenset(model["id"] for model in MODELS if is_selectable_model(model))


def get_model(model_id: str) -> ModelDefinition | None:
    return _BY_ID.get(model_id)


def get_models_by_provider(provider: str) -> tuple[ModelDefinition, ...]:
    return tuple(model for model in MODELS if model["provider"] == provider)


def get_available_models(providers: Iterable[str]) -> tuple[ModelDefinition, ...]:
    available = set(providers)
    return tuple(
        model
        for model in MODELS
        if model["provider"] in available and is_selectable_model(model)
    )


def resolve_selectable_model_id(model_id: str) -> str | None:
    seen: set[str] = set()
    model = get_model(model_id)
    while model is not None and model["id"] not in seen:
        if is_selectable_model(model):
            return model["id"]
        seen.add(model["id"])
        model = get_model(model.get("supersededBy", ""))
    return None


def _utc(at: datetime | None) -> datetime:
    if at is None:
        return datetime.now(UTC)
    return at.astimezone(UTC) if at.tzinfo else at.replace(tzinfo=UTC)


def _scheduled(model: ModelDefinition, at: datetime) -> ModelDefinition:
    pricing = model.get("scheduledPricing")
    if not pricing:
        return {}
    try:
        effective = _utc(datetime.fromisoformat(pricing["effectiveFrom"]))
    except (KeyError, TypeError, ValueError):
        return {}
    return pricing if _utc(at) >= effective else {}


def _rates(rate_card: ModelDefinition) -> ModelTokenRates:
    return {field: rate_card[field] for field in _RATE_FIELDS}


def effective_base_rates(
    model: ModelDefinition,
    at: datetime | None = None,
) -> ModelTokenRates:
    return _rates(_scheduled(model, _utc(at)) or model)


def effective_peak_pricing(
    model: ModelDefinition,
    at: datetime | None = None,
) -> ModelDefinition | None:
    return _scheduled(model, _utc(at)).get("peakPricing", model.get("peakPricing"))


def effective_long_context_pricing(
    model: ModelDefinition,
    at: datetime | None = None,
) -> ModelDefinition | None:
    return _scheduled(model, _utc(at)).get(
        "longContextPricing",
        model.get("longContextPricing"),
    )


def with_effective_pricing(
    model: ModelDefinition,
    at: datetime | None = None,
) -> ModelDefinition:
    if not model.get("scheduledPricing"):
        return model
    moment = _utc(at)
    projected = {
        key: value for key, value in model.items() if key != "scheduledPricing"
    }
    projected.update(effective_base_rates(model, moment))
    peak = effective_peak_pricing(model, moment)
    if peak is not None:
        projected["peakPricing"] = peak
    long_context = effective_long_context_pricing(model, moment)
    if long_context is not None:
        projected["longContextPricing"] = long_context
    return projected


def effective_model_region(
    model: ModelDefinition | None,
    requested: str | None = None,
) -> str:
    regions = (model or {}).get("regions") or ["us"]
    return requested if requested and requested in regions else regions[0]


def price_multiplier_at(
    model: ModelDefinition | None,
    at: datetime,
    region: str | None = None,
) -> float:
    if model is None or effective_model_region(model, region) in model.get(
        "regionPricing", {}
    ):
        return 1
    at = _utc(at)
    peak = effective_peak_pricing(model, at)
    if not peak:
        return 1
    minute = at.hour * 60 + at.minute
    for window in peak["windows"]:
        start, end = window["startMinuteUtc"], window["endMinuteUtc"]
        wraps = start > end
        active = (minute >= start or minute < end) if wraps else start <= minute < end
        if not active:
            continue
        started = at - timedelta(days=1) if wraps and minute < end else at
        weekday = (started.weekday() + 1) % 7
        weekdays = window.get("daysOfWeekUtc")
        if weekdays and weekday not in weekdays:
            continue
        if started.date().isoformat() in peak.get("excludedDatesUtc", ()):
            continue
        return peak["multiplier"]
    return 1


def model_region_rates(
    model: ModelDefinition,
    requested: str | None = None,
    at: datetime | None = None,
    prompt_tokens: int | None = None,
) -> ModelTokenRates:
    override = model.get("regionPricing", {}).get(
        effective_model_region(model, requested)
    )
    if override:
        return {
            "inputPricePerMTok": override["inputPricePerMTok"],
            "outputPricePerMTok": override["outputPricePerMTok"],
            "cacheReadPricePerMTok": override.get(
                "cacheReadPricePerMTok", override["inputPricePerMTok"]
            ),
            "cacheWritePricePerMTok": override.get(
                "cacheWritePricePerMTok", override["inputPricePerMTok"]
            ),
        }
    moment = _utc(at)
    band = effective_long_context_pricing(model, moment)
    if band and prompt_tokens is not None and prompt_tokens > band["aboveInputTokens"]:
        return _rates(band)
    return effective_base_rates(model, moment)


class AIModelRoutes:
    def __init__(self, bonds: BondRegistry, sessions: Sessions) -> None:
        self.bonds, self.sessions = bonds, sessions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/ai/models", self.list, methods=["GET"])
        return router

    async def list(self, request: Request) -> Response:
        await self.sessions.authenticate(request)
        at = datetime.now(UTC)
        models = get_available_models(self.bonds.get_all("ai"))
        return json_response(
            {"models": [with_effective_pricing(model, at) for model in models]}
        )
