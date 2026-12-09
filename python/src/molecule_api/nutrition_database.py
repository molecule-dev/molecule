"""Application-scoped food and nutrition reference lookups."""

from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "nutrition-database"
type NutritionUnit = Literal["g", "ml"]


class NutritionFacts(TypedDict):
    referenceQuantity: float
    referenceUnit: NutritionUnit
    calories: float | None
    protein: float | None
    fat: float | None
    saturatedFat: float | None
    carbs: float | None
    sugar: float | None
    fiber: float | None
    sodium: float | None


class ServingSize(TypedDict):
    quantity: float
    unit: NutritionUnit
    label: str


class ServingFacts(NutritionFacts):
    serving: ServingSize


class FoodNutrition(TypedDict):
    id: str
    name: str
    brand: str | None
    barcode: str | None
    nutrition: NutritionFacts
    perServing: ServingFacts | None
    imageUrl: str | None
    ingredientsText: str
    source: str


class SearchFoodOptions(TypedDict, total=False):
    limit: int
    page: int


@runtime_checkable
class NutritionDatabaseProvider(Protocol):
    async def search_food(
        self, query: str, options: SearchFoodOptions | None = None
    ) -> list[FoodNutrition]: ...
    async def get_food_by_barcode(self, barcode: str) -> FoodNutrition | None: ...
    async def get_food(self, food_id: str) -> FoodNutrition | None: ...


class NutritionDatabase:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: NutritionDatabaseProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> NutritionDatabaseProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, NutritionDatabaseProvider):
            raise TypeError(
                "The nutrition-database bond must implement NutritionDatabaseProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def search_food(
        self, query: str, options: SearchFoodOptions | None = None
    ) -> list[FoodNutrition]:
        return await self.get_provider().search_food(query, options)

    async def get_food_by_barcode(self, barcode: str) -> FoodNutrition | None:
        return await self.get_provider().get_food_by_barcode(barcode)

    async def get_food(self, food_id: str) -> FoodNutrition | None:
        return await self.get_provider().get_food(food_id)
