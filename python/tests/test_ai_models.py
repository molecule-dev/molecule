"""Compare the published model catalog and pricing helpers with TypeScript."""

import json
import secrets
import shutil
import subprocess
from datetime import datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.ai_models import (
    MODEL_IDS,
    MODELS,
    effective_model_region,
    get_available_models,
    get_model,
    get_models_by_provider,
    model_region_rates,
    price_multiplier_at,
    resolve_selectable_model_id,
    with_effective_pricing,
)
from molecule_api.server import AI_MODELS, USER, create_app

MOMENTS = (
    "2026-12-04T01:00:00Z",
    "2026-12-04T02:00:00Z",
    "2026-12-05T00:30:00Z",
    "2026-12-05T02:00:00Z",
    "2027-01-01T01:30:00Z",
)

_SYNTHETIC = {
    "id": "fixture",
    "provider": "fixture",
    "inputPricePerMTok": 1,
    "outputPricePerMTok": 2,
    "cacheReadPricePerMTok": 0.5,
    "cacheWritePricePerMTok": 1.5,
    "regions": ["asia", "us"],
    "regionPricing": {"us": {"inputPricePerMTok": 20, "outputPricePerMTok": 40}},
    "peakPricing": {
        "multiplier": 2,
        "windows": [
            {"startMinuteUtc": 1380, "endMinuteUtc": 120, "daysOfWeekUtc": [5]}
        ],
        "excludedDatesUtc": ["2027-01-01"],
    },
    "scheduledPricing": {
        "effectiveFrom": "2026-12-04T02:00:00Z",
        "inputPricePerMTok": 4,
        "outputPricePerMTok": 6,
        "cacheReadPricePerMTok": 2,
        "cacheWritePricePerMTok": 3,
        "longContextPricing": {
            "aboveInputTokens": 200_000,
            "inputPricePerMTok": 12,
            "outputPricePerMTok": 24,
            "cacheReadPricePerMTok": 4,
            "cacheWritePricePerMTok": 8,
        },
    },
}


def test_catalog_pricing_and_selection_match_original_typescript():
    root = Path(__file__).resolve().parents[2] / "packages/api/resources/ai-models/src"
    node = shutil.which("node")
    if not node or not (root / "lookup.ts").is_file():
        pytest.skip("Node and the original AI model catalog are required")
    source = """
        import { registerHooks } from 'node:module'
        import { readFileSync } from 'node:fs'
        import { pathToFileURL } from 'node:url'
        const root = pathToFileURL(process.argv[1] + '/')
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === './models.js' && context.parentURL === new URL('lookup.ts', root).href)
            return next('./models.ts', context)
          return next(specifier, context)
        }})
        const { MODELS } = await import(new URL('models.ts', root))
        const {
          MODEL_IDS, getModel, resolveSelectableModelId, withEffectivePricing,
          modelRegionRates, effectiveModelRegion, priceMultiplierAt,
        } = await import(new URL('lookup.ts', root))
        const { moments, synthetic } = JSON.parse(readFileSync(0, 'utf8'))
        const models = [...MODELS, synthetic, {
          ...synthetic, id: 'invalid-schedule', scheduledPricing: {
            ...synthetic.scheduledPricing, effectiveFrom: 'invalid'
          },
        }]
        const price = models.map(model => moments.map(stamp => {
          const at = new Date(stamp)
          return {
            projected: withEffectivePricing(model, at),
            region: effectiveModelRegion(model, 'unk'),
            rates: modelRegionRates(model, 'unk', at, 400000),
            peak: priceMultiplierAt(model, at, 'unk'),
            us: modelRegionRates(model, 'us', at, 400000),
            usPeak: priceMultiplierAt(model, at, 'us'),
          }
        }))
        console.log(JSON.stringify({
          models: MODELS, price, selectable: [...MODEL_IDS],
          resolved: MODELS.map(model => resolveSelectableModelId(model.id)),
          lookup: MODELS.map(model => getModel(model.id).id),
        }))
    """
    result = subprocess.run(
        [node, "--input-type=module", "-e", source, str(root)],
        input=json.dumps({"moments": MOMENTS, "synthetic": _SYNTHETIC}),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    reference = json.loads(result.stdout)
    assert list(MODELS) == reference["models"]
    assert MODEL_IDS == set(reference["selectable"])
    assert [resolve_selectable_model_id(model["id"]) for model in MODELS] == reference[
        "resolved"
    ]
    assert [get_model(model["id"])["id"] for model in MODELS] == reference["lookup"]
    models = (
        *MODELS,
        _SYNTHETIC,
        {
            **_SYNTHETIC,
            "id": "invalid-schedule",
            "scheduledPricing": {
                **_SYNTHETIC["scheduledPricing"],
                "effectiveFrom": "invalid",
            },
        },
    )
    moments = [datetime.fromisoformat(value) for value in MOMENTS]
    assert [
        [
            {
                "projected": with_effective_pricing(model, at),
                "region": effective_model_region(model, "unk"),
                "rates": model_region_rates(model, "unk", at, 400_000),
                "peak": price_multiplier_at(model, at, "unk"),
                "us": model_region_rates(model, "us", at, 400_000),
                "usPeak": price_multiplier_at(model, at, "us"),
            }
            for at in moments
        ]
        for model in models
    ] == reference["price"]


def test_catalog_route_lists_only_selectable_bonded_models(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER, AI_MODELS])) as client:
        route = "/api/ai/models"
        anonymous = client.get(route)
        assert anonymous.status_code == 401
        assert anonymous.json()["errorKey"] == "resource.error.unauthorized"
        account = client.post(
            "/api/users",
            json={"username": "model-catalog", "password": "valid-password"},
        )
        auth = {"Authorization": account.headers["authorization"]}
        assert client.get(route, headers=auth).json() == {"models": []}
        bonds.bond("ai", "anthropic", object())
        bonds.bond("ai", "deepseek", object())
        listed = client.get(route, headers=auth).json()["models"]
        sources = get_available_models(["anthropic", "deepseek"])
        assert listed and len(get_models_by_provider("anthropic")) >= 2
        assert [model["id"] for model in listed] == [model["id"] for model in sources]
        assert {model["provider"] for model in listed} == {"anthropic", "deepseek"}
        assert all("scheduledPricing" not in model for model in listed)
