"""Application-scoped drug reference lookup and interaction records."""

from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "drug-database"
type DrugInteractionSeverity = Literal["unknown", "low", "moderate", "high"]


class DrugMatch(TypedDict):
    id: str
    name: str
    genericName: str | None
    brandName: str | None
    source: str


class DrugIngredient(TypedDict):
    id: str | None
    name: str
    strength: str | None


class DrugDetail(DrugMatch):
    dosageForms: list[str]
    ingredients: list[DrugIngredient]


class DrugInteraction(TypedDict):
    drugIds: list[str]
    severity: DrugInteractionSeverity
    description: str
    sources: list[str]


@runtime_checkable
class DrugDatabaseProvider(Protocol):
    async def search_drug(self, query: str) -> list[DrugMatch]: ...
    async def get_drug(self, drug_id: str) -> DrugDetail | None: ...
    async def check_interactions(
        self, drug_ids: list[str]
    ) -> list[DrugInteraction]: ...
    async def get_ndcs(self, drug_id: str) -> list[str]: ...


class DrugDatabase:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: DrugDatabaseProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> DrugDatabaseProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, DrugDatabaseProvider):
            raise TypeError(
                "The drug-database bond must implement DrugDatabaseProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def search_drug(self, query: str) -> list[DrugMatch]:
        return await self.get_provider().search_drug(query)

    async def get_drug(self, drug_id: str) -> DrugDetail | None:
        return await self.get_provider().get_drug(drug_id)

    async def check_interactions(self, drug_ids: list[str]) -> list[DrugInteraction]:
        return await self.get_provider().check_interactions(drug_ids)

    async def get_ndcs(self, drug_id: str) -> list[str]:
        return await self.get_provider().get_ndcs(drug_id)
