"""RxNorm concept search, details, legacy interactions, and NDC lookups."""

import os
from collections.abc import Mapping
from typing import Self
from urllib.parse import urlencode

from molecule_api.bonds.account_http import (
    AccountHttp,
    as_text,
    object_data,
    path_segment,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.drug_database import (
    DrugDetail,
    DrugIngredient,
    DrugInteraction,
    DrugInteractionSeverity,
    DrugMatch,
)

_SOURCE = "rxnorm"
_BRANDS = {"BN", "SBD", "SBDC", "SBDF", "SBDG"}
_GENERICS = {"IN", "PIN", "MIN", "SCD", "SCDC", "SCDF", "SCDG"}
_INGREDIENTS = {"IN", "PIN", "MIN"}
_SEVERITIES: dict[str, DrugInteractionSeverity] = {
    "high": "high",
    "severe": "high",
    "contraindicated": "high",
    "moderate": "moderate",
    "medium": "moderate",
    "low": "low",
    "minor": "low",
}


def _objects(value: object) -> list[Mapping[str, object]]:
    return (
        [item for item in value if isinstance(item, Mapping)]
        if isinstance(value, list)
        else []
    )


def _concepts(
    groups: object, term_types: set[str] | None = None
) -> list[Mapping[str, object]]:
    return [
        entry
        for group in _objects(groups)
        if term_types is None or as_text(group.get("tty")) in term_types
        for entry in _objects(group.get("conceptProperties"))
    ]


def _match(record: Mapping[str, object]) -> DrugMatch:
    name, term = as_text(record.get("name")), as_text(record.get("tty"))
    return {
        "id": as_text(record.get("rxcui")),
        "name": name,
        "genericName": name if term in _GENERICS else None,
        "brandName": name if term in _BRANDS else None,
        "source": _SOURCE,
    }


def _first_name(records: list[Mapping[str, object]]) -> str | None:
    return (as_text(records[0].get("name")) or None) if records else None


def _interactions(data: Mapping[str, object]) -> list[DrugInteraction]:
    matches: list[DrugInteraction] = []
    for group in _objects(data.get("fullInteractionTypeGroup")):
        source = as_text(group.get("sourceName"))
        for interaction in _objects(group.get("fullInteractionType")):
            related = [
                cui
                for item in _objects(interaction.get("minConcept"))
                if (cui := as_text(item.get("rxcui")))
            ]
            for pair in _objects(interaction.get("interactionPair")):
                members = [
                    cui
                    for item in _objects(pair.get("interactionConcept"))
                    if (
                        cui := as_text(
                            object_data(item.get("minConceptItem")).get("rxcui")
                        )
                    )
                ]
                matches.append(
                    {
                        "drugIds": members if len(members) >= 2 else related,
                        "severity": _SEVERITIES.get(
                            as_text(pair.get("severity")).strip().lower(), "unknown"
                        ),
                        "description": as_text(pair.get("description")),
                        "sources": [source] if source else [],
                    }
                )
    return matches


class RxNorm:
    def __init__(
        self, *, base_url: str | None = None, timeout_ms: float = 10_000
    ) -> None:
        self._http = AccountHttp(
            base_url
            or os.getenv("RXNORM_BASE_URL")
            or "https://rxnav.nlm.nih.gov/REST",
            timeout_ms,
            "RxNorm",
        )

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._http.close()

    async def _get(
        self, path: str, params: Mapping[str, str] | None = None
    ) -> Mapping[str, object]:
        url = f"{path}?{urlencode(params)}" if params else path
        return await self._http.json("GET", url, {"Accept": "application/json"})

    async def search_drug(self, query: str) -> list[DrugMatch]:
        if not query.strip():
            return []
        data = await self._get("/drugs.json", {"name": query})
        return [
            _match(row)
            for row in _concepts(object_data(data.get("drugGroup")).get("conceptGroup"))
        ]

    async def get_drug(self, drug_id: str) -> DrugDetail | None:
        root = f"/rxcui/{path_segment(drug_id)}"
        data = await self._get(root + "/properties.json")
        properties = object_data(data.get("properties"))
        if not as_text(properties.get("rxcui")):
            return None
        detail = _match(properties)
        try:
            related = await self._get(
                root + "/related.json", {"tty": "IN SBD SCD DF BN"}
            )
        except VendorError:
            related = {}
        groups = object_data(related.get("relatedGroup")).get("conceptGroup")
        ingredients: list[DrugIngredient] = [
            {"id": as_text(row.get("rxcui")) or None, "name": name, "strength": None}
            for row in _concepts(groups, _INGREDIENTS)
            if (name := as_text(row.get("name")))
        ]
        return {
            **detail,
            "genericName": detail["genericName"]
            or _first_name(_concepts(groups, _INGREDIENTS | {"SCD"})),
            "brandName": detail["brandName"]
            or _first_name(_concepts(groups, {"BN", "SBD"})),
            "dosageForms": [
                name
                for row in _concepts(groups, {"DF"})
                if (name := as_text(row.get("name")))
            ],
            "ingredients": ingredients,
        }

    async def check_interactions(self, drug_ids: list[str]) -> list[DrugInteraction]:
        if len(drug_ids) < 2:
            return []
        try:
            return _interactions(
                await self._get(
                    "/interaction/list.json", {"rxcuis": " ".join(drug_ids)}
                )
            )
        except VendorError as error:
            if error.status not in {404, 410, 503}:
                raise
        return []

    async def get_ndcs(self, drug_id: str) -> list[str]:
        data = await self._get(f"/rxcui/{path_segment(drug_id)}/ndcs.json")
        ndcs = object_data(object_data(data.get("ndcGroup")).get("ndcList")).get("ndc")
        return (
            [value for value in ndcs if isinstance(value, str) and value]
            if isinstance(ndcs, list)
            else []
        )
