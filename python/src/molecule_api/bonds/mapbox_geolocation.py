"""Mapbox v6 address geocoding and Search Box place suggestions."""

import os

from molecule_api.bonds.geo_data import (
    components,
    coordinates,
    haversine_distance,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.geolocation import AutocompleteOptions, GeoResult, PlaceSuggestion
from molecule_api.js_values import js_string
from molecule_api.secrets import SecretDefinition

_BASE_URL = "https://api.mapbox.com"


def _text(*values: object) -> str | None:
    return next((value for value in values if isinstance(value, str)), None)


def _result(row: dict) -> GeoResult | None:
    geometry = row.get("geometry")
    point = geometry.get("coordinates") if isinstance(geometry, dict) else None
    position = (
        coordinates(point[1], point[0])
        if isinstance(point, list) and len(point) >= 2
        else None
    )
    settings = row.get("properties")
    if position is None or not isinstance(settings, dict):
        return None
    context = settings.get("context")
    if not isinstance(context, dict):
        context = {}

    def part(key: str, field: str = "name") -> str | None:
        value = context.get(key)
        return _text(value.get(field)) if isinstance(value, dict) else None

    country = part("country", "country_code")
    result: GeoResult = {
        **position,
        "formattedAddress": _text(
            settings.get("full_address"),
            settings.get("place_formatted"),
            settings.get("name"),
        )
        or "",
        "components": components(
            {
                "streetNumber": _text(
                    part("address", "address_number"), part("address", "street_number")
                ),
                "street": _text(part("street"), part("address")),
                "city": part("place"),
                "state": part("region"),
                "stateCode": part("region", "region_code"),
                "country": part("country"),
                "countryCode": country.upper() if country is not None else None,
                "postalCode": part("postcode"),
                "county": part("district"),
                "neighborhood": part("neighborhood"),
            }
        ),
    }
    if (place_id := _text(settings.get("mapbox_id"))) is not None:
        result["placeId"] = place_id
    if isinstance(box := row.get("bbox"), list) and len(box) == 4:
        southwest = coordinates(box[1], box[0])
        northeast = coordinates(box[3], box[2])
        if southwest is not None and northeast is not None:
            result["bounds"] = {"northeast": northeast, "southwest": southwest}
    return result


class MapboxGeolocation:
    """Use Mapbox to look up addresses and autocomplete place queries."""

    distance = staticmethod(haversine_distance)
    secret_definitions = (
        SecretDefinition(
            "MAPBOX_ACCESS_TOKEN",
            "Mapbox access token for geocoding and Search Box.",
            help_url="https://account.mapbox.com/access-tokens/",
        ),
    )

    def __init__(
        self,
        *,
        base_url: str = _BASE_URL,
        access_token: str | None = None,
        language: str | None = None,
        country: str | None = None,
        timeout_ms: float = 10000,
    ) -> None:
        self._http = JsonHttpClient(base_url, timeout=timeout_ms / 1000)
        self._token = access_token
        self._language = language
        self._country = country

    @classmethod
    def from_environment(cls) -> "MapboxGeolocation":
        return cls(
            base_url=os.getenv("MAPBOX_BASE_URL", _BASE_URL),
            access_token=os.getenv("MAPBOX_ACCESS_TOKEN"),
        )

    async def _fetch(self, path: str, params: dict[str, str]) -> dict:
        token = (
            self._token if self._token is not None else os.getenv("MAPBOX_ACCESS_TOKEN")
        )
        if not token:
            raise VendorError(
                "NOT_CONFIGURED", "Set MAPBOX_ACCESS_TOKEN to use Mapbox geolocation."
            )
        payload = await self._http.get(path, {**params, "access_token": token})
        if not isinstance(payload, dict):
            raise VendorError("UPSTREAM_ERROR", "Mapbox returned an invalid response.")
        return payload

    async def _geocode(self, operation: str, params: dict[str, str]) -> list[GeoResult]:
        if self._language:
            params["language"] = self._language
        payload = await self._fetch(f"search/geocode/v6/{operation}", params)
        return [
            result
            for row in payload.get("features") or []
            if isinstance(row, dict) and (result := _result(row)) is not None
        ]

    async def geocode(self, address: str) -> list[GeoResult]:
        params = {"q": address}
        if self._country:
            params["country"] = self._country
        return await self._geocode("forward", params)

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        return await self._geocode(
            "reverse", {"longitude": js_string(lng), "latitude": js_string(lat)}
        )

    async def autocomplete(
        self, query: str, options: AutocompleteOptions | None = None
    ) -> list[PlaceSuggestion]:
        options = options or {}
        params = {"q": query}
        language = options.get("language")
        if language is None:
            language = self._language
        if language:
            params["language"] = language
        if countries := options.get("countries"):
            params["country"] = ",".join(countries)
        elif self._country:
            params["country"] = self._country
        if position := options.get("location"):
            params["proximity"] = (
                f"{js_string(position['lng'])},{js_string(position['lat'])}"
            )
        if "limit" in options:
            params["limit"] = js_string(min(options["limit"], 10))
        if session := options.get("sessionToken"):
            params["session_token"] = session
        payload = await self._fetch("search/searchbox/v1/suggest", params)
        suggestions = []
        for row in payload.get("suggestions") or []:
            if (
                isinstance(row, dict)
                and (place_id := _text(row.get("mapbox_id"))) is not None
            ):
                name = _text(row.get("name")) or ""
                full = row.get("full_address")
                place = row.get("place_formatted")
                suggestions.append(
                    {
                        "placeId": place_id,
                        "mainText": name,
                        "secondaryText": _text(place, full) or "",
                        "description": _text(full, place, name) or "",
                    }
                )
        return suggestions
