"""Open Food Facts barcode lookups, paged search, and nutrition normalization."""

import os
import re
from collections.abc import Mapping
from math import floor, isfinite
from typing import Self

from molecule_api.bonds.account_http import as_text, object_data, path_segment
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.nutrition_database import (
    FoodNutrition,
    NutritionFacts,
    NutritionUnit,
    SearchFoodOptions,
    ServingFacts,
)

_SOURCE = "open-food-facts"
_LIQUID = re.compile(r"\b(?:ml|cl|dl|l|liter|litre)\b")
_SEARCH_FIELDS = (
    "code,_id,product_name,product_name_en,brands,image_front_url,image_url,"
    "ingredients_text,ingredients_text_en,serving_size,serving_quantity,"
    "product_quantity_unit,quantity,nutriments"
)


class OpenFoodFactsRateLimitedError(VendorError):
    def __init__(self, retry_after_seconds: int | None) -> None:
        super().__init__(
            "RATE_LIMITED",
            "Open Food Facts API returned HTTP 429.",
            429,
            retry_after_seconds=retry_after_seconds,
        )


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        return None
    if isinstance(value, str) and not value.strip():
        return 0.0
    try:
        parsed = float(value)
    except (OverflowError, ValueError):
        return None
    return parsed if isfinite(parsed) else None


def _unit(product: Mapping[str, object]) -> NutritionUnit:
    return (
        "ml"
        if as_text(product.get("product_quantity_unit")).lower() in {"ml", "l"}
        or _LIQUID.search(as_text(product.get("quantity")).lower())
        else "g"
    )


def _facts(
    raw: Mapping[str, object], suffix: str, quantity: float, unit: NutritionUnit
) -> NutritionFacts:
    sodium = _number(raw.get(f"sodium_{suffix}"))
    if sodium is None and (salt := _number(raw.get(f"salt_{suffix}"))) is not None:
        sodium = salt / 2.5
    return {
        "referenceQuantity": quantity,
        "referenceUnit": unit,
        "calories": _number(raw.get(f"energy-kcal_{suffix}")),
        "protein": _number(raw.get(f"proteins_{suffix}")),
        "fat": _number(raw.get(f"fat_{suffix}")),
        "saturatedFat": _number(raw.get(f"saturated-fat_{suffix}")),
        "carbs": _number(raw.get(f"carbohydrates_{suffix}")),
        "sugar": _number(raw.get(f"sugars_{suffix}")),
        "fiber": _number(raw.get(f"fiber_{suffix}")),
        "sodium": sodium * 1000 if sodium is not None else None,
    }


def _serving(
    product: Mapping[str, object], raw: Mapping[str, object], unit: NutritionUnit
) -> ServingFacts | None:
    quantity = _number(product.get("serving_quantity"))
    if quantity is None or quantity <= 0 or not raw:
        return None
    facts = _facts(raw, "serving", quantity, unit)
    if not any(
        value is not None
        for key, value in facts.items()
        if key not in {"referenceUnit", "referenceQuantity"}
    ):
        return None
    return {
        **facts,
        "serving": {
            "quantity": quantity,
            "unit": unit,
            "label": as_text(product.get("serving_size")).strip(),
        },
    }


def _localized(product: Mapping[str, object], key: str) -> str:
    local = as_text(product.get(key))
    if local.strip():
        return local
    english = as_text(product.get(key + "_en"))
    return english if english.strip() else ""


def _product(product: Mapping[str, object]) -> FoodNutrition:
    unit = _unit(product)
    nutriments = object_data(product.get("nutriments"))
    barcode = product.get("code")
    return {
        "id": as_text(barcode, as_text(product.get("_id"))),
        "name": _localized(product, "product_name"),
        "brand": as_text(product.get("brands")).split(",", 1)[0].strip() or None,
        "barcode": as_text(barcode) or None,
        "nutrition": _facts(nutriments, "100g", 100, unit),
        "perServing": _serving(product, nutriments, unit),
        "imageUrl": as_text(product.get("image_front_url"))
        or as_text(product.get("image_url"))
        or None,
        "ingredientsText": _localized(product, "ingredients_text"),
        "source": _SOURCE,
    }


class OpenFoodFacts:
    def __init__(
        self,
        *,
        base_url: str | None = None,
        user_agent: str | None = None,
        timeout_ms: float = 10_000,
    ) -> None:
        if not isfinite(timeout_ms) or timeout_ms <= 0:
            raise ValueError("Open Food Facts timeout must be positive and finite.")
        self._user_agent = (
            user_agent
            or os.getenv("OPEN_FOOD_FACTS_USER_AGENT")
            or "OpenFoodFactsClient/1.0"
        )
        self._http = JsonHttpClient(
            base_url
            or os.getenv("OPEN_FOOD_FACTS_BASE_URL")
            or "https://world.openfoodfacts.org",
            timeout=timeout_ms / 1000,
            numeric_retry_rounding=floor,
        )

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def _get(
        self, path: str, params: Mapping[str, str] | None = None
    ) -> Mapping[str, object]:
        try:
            raw = await self._http.get(
                path, params or {}, headers={"User-Agent": self._user_agent}
            )
        except VendorError as error:
            if error.status == 429:
                raise OpenFoodFactsRateLimitedError(error.retry_after_seconds) from None
            raise
        if not isinstance(raw, Mapping):
            raise VendorError(
                "UPSTREAM_ERROR", "Open Food Facts returned an invalid JSON object."
            )
        return raw

    async def search_food(
        self, query: str, options: SearchFoodOptions | None = None
    ) -> list[FoodNutrition]:
        settings = options or {}
        data = await self._get(
            "/cgi/search.pl",
            {
                "search_terms": query,
                "json": "1",
                "page_size": str(settings.get("limit", 20)),
                "page": str(settings.get("page", 1)),
                "fields": _SEARCH_FIELDS,
            },
        )
        products = data.get("products")
        return (
            [_product(product) for product in products if isinstance(product, Mapping)]
            if isinstance(products, list)
            else []
        )

    async def get_food_by_barcode(self, barcode: str) -> FoodNutrition | None:
        data = await self._get(f"/api/v2/product/{path_segment(barcode)}.json")
        product = data.get("product")
        return (
            _product(product)
            if data.get("status") == 1 and isinstance(product, Mapping)
            else None
        )

    async def get_food(self, food_id: str) -> FoodNutrition | None:
        return await self.get_food_by_barcode(food_id)
