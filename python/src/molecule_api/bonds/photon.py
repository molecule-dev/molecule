"""Photon OpenStreetMap geocoding and place suggestions."""

import os
from collections.abc import Sequence
from math import floor, log2

from molecule_api.bonds.geo_data import (
    components,
    haversine_distance,
    join_address,
    number,
    text,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.geolocation import (
    AutocompleteOptions,
    GeoResult,
    LatLng,
    PlaceSuggestion,
)
from molecule_api.js_values import UNDEFINED, js_string

_BASE_URL = "https://photon.komoot.io"


def _photon_number(value: object) -> float | None:
    if value is None:
        return 0.0
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (str, list)):
        value = js_string(value).strip().strip("\ufeff").strip()
        if not value:
            return 0.0
        if "_" in value:
            return None
        if value.lower().startswith(("0x", "0b", "0o")):
            try:
                return number(int(value, 0))
            except ValueError:
                return None
    return number(value)


def _position(lat: object, lng: object) -> LatLng | None:
    latitude, longitude = _photon_number(lat), _photon_number(lng)
    if latitude is None or longitude is None:
        return None
    return {"lat": latitude, "lng": longitude}


def _point(feature: dict) -> GeoResult | None:
    geometry = feature.get("geometry")
    values = geometry.get("coordinates") if isinstance(geometry, dict) else None
    position = (
        _position(values[1], values[0])
        if isinstance(values, list) and len(values) >= 2
        else None
    )
    if position is None:
        return None
    properties = feature.get("properties")
    if not isinstance(properties, dict):
        properties = {}
    country = text(properties.get("countrycode"))
    address = components(
        {
            "streetNumber": text(properties.get("housenumber")),
            "street": text(properties.get("street")),
            "city": text(properties.get("city")),
            "state": text(properties.get("state")),
            "country": text(properties.get("country")),
            "countryCode": country.upper() if country else None,
            "postalCode": text(properties.get("postcode")),
            "county": text(properties.get("county")),
            "neighborhood": text(properties.get("district")),
        }
    )
    street = " ".join(
        part for part in (address.get("streetNumber"), address.get("street")) if part
    )
    name = text(properties.get("name"))
    result: GeoResult = {
        **position,
        "components": address,
        "formattedAddress": join_address(
            name if name != street else None,
            street,
            address.get("city"),
            address.get("state"),
            address.get("country"),
        ),
    }
    osm_id = _photon_number(properties.get("osm_id", UNDEFINED))
    osm_type = text(properties.get("osm_type"))
    if osm_id is not None and osm_type:
        result["placeId"] = f"photon:{osm_type.lower()}{js_string(osm_id)}"
    if isinstance(extent := properties.get("extent"), list) and len(extent) == 4:
        southwest = _position(extent[3], extent[0])
        northeast = _position(extent[1], extent[2])
        if southwest is not None and northeast is not None:
            result["bounds"] = {"southwest": southwest, "northeast": northeast}
    return result


class Photon:
    """Normalize Photon GeoJSON with optional language and country filtering."""

    distance = staticmethod(haversine_distance)

    def __init__(
        self,
        *,
        base_url: str = _BASE_URL,
        language: str | None = None,
        country_codes: Sequence[str] = (),
        limit: int = 10,
        timeout_ms: float = 10000,
    ) -> None:
        self._http = JsonHttpClient(base_url, timeout=timeout_ms / 1000)
        self._language = language
        self._countries = tuple(country_codes)
        self._limit = max(1, min(limit, 50))

    @classmethod
    def from_environment(cls) -> "Photon":
        return cls(
            base_url=os.getenv("PHOTON_BASE_URL") or _BASE_URL,
            language=os.getenv("PHOTON_LANG"),
        )

    async def _fetch(
        self, path: str, params: dict[str, str], countries: Sequence[str] = ()
    ) -> list[GeoResult]:
        query = {"lang": self._language} if self._language else {}
        payload = await self._http.get(path, {**query, **params})
        if not isinstance(payload, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "Photon returned an invalid feature collection."
            )
        results = []
        wanted = {code.upper() for code in countries}
        for feature in payload.get("features") or []:
            parsed = _point(feature) if isinstance(feature, dict) else None
            if parsed is not None and (
                not wanted or parsed["components"].get("countryCode") in wanted
            ):
                results.append(parsed)
        return results

    async def geocode(self, address: str) -> list[GeoResult]:
        return await self._fetch(
            "api", {"q": address, "limit": js_string(self._limit)}, self._countries
        )

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        return await self._fetch(
            "reverse", {"lat": js_string(lat), "lon": js_string(lng), "limit": "1"}
        )

    async def autocomplete(
        self, query: str, options: AutocompleteOptions | None = None
    ) -> list[PlaceSuggestion]:
        options = options or {}
        limit = options.get("limit")
        params = {
            "q": query,
            "limit": js_string(min(self._limit if limit is None else limit, 50)),
        }
        if language := options.get("language"):
            params["lang"] = language
        if center := options.get("location"):
            params.update(lat=js_string(center["lat"]), lon=js_string(center["lng"]))
            if (radius := options.get("radius")) is not None and radius > 0:
                zoom = floor(log2(40075016 / radius) + 0.5)
                params["zoom"] = str(max(1, min(zoom, 16)))
        countries = options.get("countries")
        results = await self._fetch(
            "api", params, self._countries if countries is None else countries
        )
        return [
            {
                "placeId": row.get(
                    "placeId", f"photon:{js_string(row['lat'])},{js_string(row['lng'])}"
                ),
                "mainText": row["components"].get("street")
                or row["formattedAddress"].split(",")[0],
                "secondaryText": join_address(
                    row["components"].get("city"),
                    row["components"].get("state")
                    or row["components"].get("stateCode"),
                    row["components"].get("country"),
                ),
                "description": row["formattedAddress"],
                "location": {"lat": row["lat"], "lng": row["lng"]},
            }
            for row in results
        ]
