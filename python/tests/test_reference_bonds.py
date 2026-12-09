"""RxNorm and Open Food Facts wire and live public data checks."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.drug_database_rxnorm import RxNorm
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.nutrition_open_food_facts import (
    OpenFoodFacts,
    OpenFoodFactsRateLimitedError,
)
from molecule_api.drug_database import DrugDatabase
from molecule_api.nutrition_database import NutritionDatabase

_PRODUCT = {
    "code": "0012345678905",
    "product_name": "  ",
    "product_name_en": "Fixture drink",
    "brands": "  Market A, Market B  ",
    "image_front_url": "https://example.org/drink.jpg",
    "image_url": "https://example.org/fallback.jpg",
    "ingredients_text_en": "Water, oats",
    "quantity": "1 litre",
    "serving_quantity": "250",
    "serving_size": "  1 glass  ",
    "nutriments": {
        "energy-kcal_100g": "45",
        "proteins_100g": 1.5,
        "fat_100g": 2,
        "saturated-fat_100g": 0.1,
        "carbohydrates_100g": 5,
        "sugars_100g": 3,
        "fiber_100g": 0,
        "salt_100g": 0.2,
        "energy-kcal_serving": 112.5,
        "sodium_serving": "0.08",
        "salt_serving": "3",
    },
}


def _record(cui, name, term=None):
    return {"rxcui": cui, "name": name, "tty": term}


@pytest.fixture
def reference_api():
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _payload(self, path, query):
            if path == "/REST/drugs.json":
                return 200, {
                    "drugGroup": {
                        "conceptGroup": [
                            {
                                "conceptProperties": [
                                    _record("11", "Generic name", "IN")
                                ]
                            },
                            {"conceptProperties": [_record("99", "Brand name", "SBD")]},
                        ]
                    }
                }
            if path.startswith("/REST/rxcui/") and path.endswith("/properties.json"):
                if "/missing/" in path:
                    return 200, {"properties": {}}
                return 200, {"properties": _record("99", "Brand name", "SBD")}
            if path.startswith("/REST/rxcui/") and path.endswith("/related.json"):
                if "/degraded/" in path:
                    return 503, {"error": "Temporarily unavailable"}
                return 200, {
                    "relatedGroup": {
                        "conceptGroup": [
                            {
                                "tty": "IN",
                                "conceptProperties": [
                                    _record("11", "Generic name"),
                                    _record(None, "Other ingredient"),
                                ],
                            },
                            {
                                "tty": "DF",
                                "conceptProperties": [_record("7", "Oral tablet")],
                            },
                        ]
                    }
                }
            if path == "/REST/rxcui/99/ndcs.json":
                return 200, {"ndcGroup": {"ndcList": {"ndc": ["12345678901", "", 42]}}}
            if path == "/REST/interaction/list.json":
                codes = query["rxcuis"][0]
                if "retired" in codes:
                    return 410, {}
                if "upstream" in codes:
                    return 500, {}
                return 200, {
                    "fullInteractionTypeGroup": [
                        {
                            "sourceName": "Fixture source",
                            "fullInteractionType": [
                                {
                                    "minConcept": [
                                        _record("11", "One"),
                                        _record("99", "Two"),
                                    ],
                                    "interactionPair": [
                                        {
                                            "description": "Fixture finding",
                                            "severity": " severe ",
                                            "interactionConcept": [
                                                {
                                                    "minConceptItem": _record(
                                                        "17", "Three"
                                                    )
                                                },
                                                {
                                                    "minConceptItem": _record(
                                                        "19", "Four"
                                                    )
                                                },
                                            ],
                                        },
                                        {
                                            "description": "Fallback finding",
                                            "severity": "minor",
                                        },
                                    ],
                                }
                            ],
                        }
                    ]
                }
            if path == "/cgi/search.pl":
                return (
                    (429, {})
                    if query.get("search_terms") == ["rate limit"]
                    else (
                        200,
                        {
                            "products": [
                                _PRODUCT,
                                {
                                    "_id": "nameless",
                                    "nutriments": {"fat_100g": "invalid"},
                                },
                            ]
                        },
                    )
                )
            if path == "/api/v2/product/0012345678905.json":
                return 200, {"status": 1, "product": _PRODUCT}
            return 200, {"status": 0}

        def do_GET(self):
            parsed = urlsplit(self.path)
            query = parse_qs(parsed.query)
            seen.append((parsed.path, query, self.headers.get("User-Agent")))
            status, raw = self._payload(parsed.path, query)
            data = json.dumps(raw).encode()
            self.send_response(status)
            if status == 429:
                self.send_header("Retry-After", "3.8")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", seen
        finally:
            server.shutdown()
            thread.join()


async def test_rxnorm_reference_and_retired_interactions(reference_api):
    url, seen = reference_api
    rxnorm = RxNorm(base_url=url + "/REST")
    database = DrugDatabase(BondRegistry())
    database.set_provider(rxnorm)
    try:
        assert await database.search_drug("   ") == [] and not seen
        matches = await database.search_drug("brand & generic")
        assert seen[-1][:2] == ("/REST/drugs.json", {"name": ["brand & generic"]})
        assert [(match["genericName"], match["brandName"]) for match in matches] == [
            ("Generic name", None),
            (None, "Brand name"),
        ]
        detail = await database.get_drug("99/encoded")
        assert detail == {
            "id": "99",
            "name": "Brand name",
            "genericName": "Generic name",
            "brandName": "Brand name",
            "dosageForms": ["Oral tablet"],
            "ingredients": [
                {"id": "11", "name": "Generic name", "strength": None},
                {"id": None, "name": "Other ingredient", "strength": None},
            ],
            "source": "rxnorm",
        }
        assert seen[-1][:2] == (
            "/REST/rxcui/99%2Fencoded/related.json",
            {"tty": ["IN SBD SCD DF BN"]},
        )
        assert await database.get_drug("missing") is None
        assert (await database.get_drug("degraded"))["ingredients"] == []
        assert await database.get_ndcs("99") == ["12345678901"]
        checked = await database.check_interactions(["11", "99"])
        assert checked == [
            {
                "drugIds": ["17", "19"],
                "severity": "high",
                "description": "Fixture finding",
                "sources": ["Fixture source"],
            },
            {
                "drugIds": ["11", "99"],
                "severity": "low",
                "description": "Fallback finding",
                "sources": ["Fixture source"],
            },
        ]
        assert await database.check_interactions(["11", "retired"]) == []
        before = len(seen)
        assert await database.check_interactions(["11"]) == [] and len(seen) == before
        with pytest.raises(VendorError) as failure:
            await database.check_interactions(["11", "upstream"])
        assert failure.value.status == 500
    finally:
        await rxnorm.close()


async def test_open_food_facts_serving_barcode_and_pagination(
    reference_api, monkeypatch
):
    url, seen = reference_api
    monkeypatch.setenv("OPEN_FOOD_FACTS_BASE_URL", url)
    monkeypatch.setenv("OPEN_FOOD_FACTS_USER_AGENT", "Molecule test fixture")
    database = NutritionDatabase(BondRegistry())
    database.set_provider(OpenFoodFacts.from_environment())
    matches = await database.search_food("drink & oats", {"limit": 5, "page": 3})
    path, query, agent = seen[-1]
    assert path == "/cgi/search.pl" and agent == "Molecule test fixture"
    assert (
        query["search_terms"] == ["drink & oats"]
        and query["page_size"] == ["5"]
        and query["page"] == ["3"]
    )
    assert "nutriments" in query["fields"][0]
    first, second = matches
    assert (
        first["name"] == "Fixture drink"
        and first["brand"] == "Market A"
        and first["ingredientsText"] == "Water, oats"
    )
    assert (
        first["barcode"] == "0012345678905"
        and first["imageUrl"] == "https://example.org/drink.jpg"
    )
    assert (
        first["nutrition"]["sodium"] == 80
        and first["nutrition"]["fiber"] == 0
        and first["nutrition"]["referenceUnit"] == "ml"
    )
    serving = first["perServing"]
    assert serving["referenceQuantity"] == 250 and serving["sodium"] == 80
    assert serving["serving"] == {"quantity": 250, "unit": "ml", "label": "1 glass"}
    assert (
        second["id"] == "nameless"
        and second["barcode"] is None
        and second["perServing"] is None
    )
    assert (
        await database.get_food_by_barcode(first["barcode"])
        == await database.get_food(first["id"])
        == first
    )
    assert await database.get_food("missing") is None
    with pytest.raises(OpenFoodFactsRateLimitedError) as limited:
        await database.search_food("rate limit")
    assert limited.value.retry_after_seconds == 3


@pytest.mark.skipif(
    not os.getenv("MOLECULE_TEST_LIVE_REFERENCE"),
    reason="Public reference API checks are opt-in",
)
async def test_public_rxnorm_and_open_food_facts():
    rxnorm = RxNorm()
    try:
        result = await rxnorm.get_drug("1191")
        assert (
            result is not None
            and result["id"] == "1191"
            and result["name"].lower() == "aspirin"
        )
        assert any(
            drug["id"] and "aspirin" in drug["name"].lower()
            for drug in await rxnorm.search_drug("aspirin")
        )
    finally:
        await rxnorm.close()
    nutrition = OpenFoodFacts(
        user_agent="Molecule parity verification/1.0 (https://github.com/molecule-dev/molecule)",
        timeout_ms=20_000,
    )
    result = await nutrition.get_food_by_barcode("3017620422003")
    assert result is not None and result["barcode"] == "3017620422003"
    assert result["name"] and result["nutrition"]["referenceQuantity"] == 100
