"""Nominatim address search, reverse geocoding, and self-hosted suggestions."""

import asyncio
import os
from collections.abc import Sequence
from math import cos, pi
from time import monotonic
from urllib.parse import urlsplit

from molecule_api.bonds.geo_data import (
    components,
    coordinates,
    first_string,
    haversine_distance,
    join_address,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.geolocation import (
    AutocompleteOptions,
    GeoResult,
    LatLng,
    PlaceSuggestion,
)
from molecule_api.js_values import js_string

_BASE_URL = "https://nominatim.openstreetmap.org"
_DEFAULT_AGENT = "Molecule Python (https://github.com/molecule-dev/molecule)"


def _result(row: dict) -> GeoResult | None:
    position = coordinates(row.get("lat"), row.get("lon"))
    if position is None:
        return None
    address = row.get("address")
    if not isinstance(address, dict):
        address = {}
    region_code = first_string(address.get("ISO3166-2-lvl4"))
    country = first_string(address.get("country_code"))
    parsed = components(
        {
            "streetNumber": first_string(address.get("house_number")),
            "street": first_string(address.get("road")),
            "city": first_string(
                address.get("city"),
                address.get("town"),
                address.get("village"),
                address.get("municipality"),
            ),
            "state": first_string(address.get("state")),
            "stateCode": region_code.split("-")[1]
            if region_code and "-" in region_code
            else None,
            "country": first_string(address.get("country")),
            "countryCode": country.upper() if country is not None else None,
            "postalCode": first_string(address.get("postcode")),
            "county": first_string(address.get("county")),
            "neighborhood": first_string(
                address.get("neighbourhood"), address.get("suburb")
            ),
        }
    )
    result: GeoResult = {
        **position,
        "formattedAddress": first_string(row.get("display_name")) or "",
        "components": parsed,
    }
    if isinstance(place_id := row.get("place_id"), (str, int)):
        result["placeId"] = js_string(place_id)
    if isinstance(box := row.get("boundingbox"), list) and len(box) == 4:
        southwest = coordinates(box[0], box[2])
        northeast = coordinates(box[1], box[3])
        if southwest is not None and northeast is not None:
            result["bounds"] = {"northeast": northeast, "southwest": southwest}
    return result


def _viewbox(center: LatLng, radius_meters: float) -> str:
    lat, lng = center["lat"], center["lng"]
    lat_delta = radius_meters / 111320
    lng_delta = radius_meters / (111320 * cos(lat * pi / 180))
    return ",".join(
        js_string(value)
        for value in (lng - lng_delta, lat - lat_delta, lng + lng_delta, lat + lat_delta)
    )


class Nominatim:
    """Fetch address matches from an OpenStreetMap Nominatim instance."""

    distance = staticmethod(haversine_distance)

    def __init__(
        self,
        *,
        base_url: str = _BASE_URL,
        user_agent: str = _DEFAULT_AGENT,
        email: str | None = None,
        language: str | None = None,
        country_codes: Sequence[str] = (),
        limit: int = 10,
        timeout_ms: float = 10000,
    ) -> None:
        self._http = JsonHttpClient(base_url, timeout=timeout_ms / 1000)
        self._headers = {"User-Agent": user_agent}
        self._options = {"format": "jsonv2", "addressdetails": "1"}
        if email:
            self._options["email"] = email
        if language:
            self._options["accept-language"] = language
        self._countries = tuple(country_codes)
        self._limit = limit
        self._public = urlsplit(base_url).hostname == "nominatim.openstreetmap.org"
        self._limit_lock = asyncio.Lock()
        self._not_before = 0.0

    @classmethod
    def from_environment(cls) -> "Nominatim":
        return cls(
            base_url=os.getenv("NOMINATIM_BASE_URL") or _BASE_URL,
            user_agent=os.getenv("NOMINATIM_USER_AGENT") or _DEFAULT_AGENT,
            email=os.getenv("NOMINATIM_EMAIL"),
        )

    async def _fetch(self, path: str, params: dict[str, str]) -> object:
        if self._public:
            async with self._limit_lock:
                delay = self._not_before - monotonic()
                if delay > 0:
                    await asyncio.sleep(delay)
                self._not_before = monotonic() + 1
                return await self._http.get(
                    path, {**self._options, **params}, headers=self._headers
                )
        return await self._http.get(
            path, {**self._options, **params}, headers=self._headers
        )

    async def _search(
        self, params: dict[str, str], countries: Sequence[str]
    ) -> list[dict]:
        if countries:
            params["countrycodes"] = ",".join(countries).lower()
        payload = await self._fetch("search", params)
        if not isinstance(payload, list):
            raise VendorError(
                "UPSTREAM_ERROR", "Nominatim returned an invalid search result."
            )
        return [row for row in payload if isinstance(row, dict)]

    async def geocode(self, address: str) -> list[GeoResult]:
        results = await self._search(
            {"q": address, "limit": js_string(self._limit)}, self._countries
        )
        return [result for row in results if (result := _result(row)) is not None]

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        payload = await self._fetch("reverse", {"lat": js_string(lat), "lon": js_string(lng)})
        if not isinstance(payload, dict) or "error" in payload:
            return []
        result = _result(payload)
        return [result] if result is not None else []

    async def autocomplete(
        self, query: str, options: AutocompleteOptions | None = None
    ) -> list[PlaceSuggestion]:
        if self._public:
            raise NotImplementedError(
                "Nominatim autocomplete requires a self-hosted instance."
            )
        options = options or {}
        limit = options.get("limit")
        params = {
            "q": query,
            "limit": js_string(min(self._limit, 10) if limit is None else limit),
        }
        if language := options.get("language"):
            params["accept-language"] = language
        if center := options.get("location"):
            radius = options.get("radius")
            params.update(
                viewbox=_viewbox(center, 50_000 if radius is None else radius),
                bounded="0",
            )
        rows = await self._search(params, options.get("countries") or self._countries)
        matches = []
        for row in rows:
            result = _result(row)
            if result is None or "placeId" not in result:
                continue
            address = result["components"]
            main_text = first_string(row.get("name"), address.get("street"))
            if main_text is None:
                main_text = result["formattedAddress"].split(",", 1)[0]
            matches.append(
                {
                    "placeId": result["placeId"],
                    "mainText": main_text,
                    "secondaryText": join_address(
                        address.get("city"),
                        first_string(address.get("state"), address.get("stateCode")),
                        address.get("country"),
                    ),
                    "description": result["formattedAddress"],
                    "location": {"lat": result["lat"], "lng": result["lng"]},
                }
            )
        return matches
