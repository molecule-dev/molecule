"""Google Maps geocoding, Places autocomplete, and timezone lookup."""

import os
from time import time

from molecule_api.bonds.geo_data import (
    components,
    coordinates,
    first_string,
    haversine_distance,
    number,
    text,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.geolocation import (
    AutocompleteOptions,
    GeoResult,
    PlaceSuggestion,
    TimezoneInfo,
)
from molecule_api.js_values import js_string
from molecule_api.secrets import SecretDefinition

_BASE_URL = "https://maps.googleapis.com"
_KNOWN_STATUSES = {
    "OVER_DAILY_LIMIT",
    "OVER_QUERY_LIMIT",
    "REQUEST_DENIED",
    "INVALID_REQUEST",
    "UNKNOWN_ERROR",
    "ZERO_RESULTS",
}


def _result(row: dict) -> GeoResult | None:
    geometry = row.get("geometry")
    if not isinstance(geometry, dict):
        return None
    location = geometry.get("location")
    if (
        not isinstance(location, dict)
        or (position := coordinates(location.get("lat"), location.get("lng"))) is None
    ):
        return None

    fields = {}
    for item in row.get("address_components") or []:
        if isinstance(item, dict):
            for kind in item.get("types") or []:
                fields.setdefault(kind, item)

    def component(kind: str, *, short: bool = False) -> str | None:
        return first_string(
            fields.get(kind, {}).get("short_name" if short else "long_name")
        )

    result: GeoResult = {
        **position,
        "formattedAddress": first_string(row.get("formatted_address")) or "",
        "components": components(
            {
                "streetNumber": component("street_number"),
                "street": component("route"),
                "city": first_string(
                    component("locality"), component("sublocality_level_1")
                ),
                "state": component("administrative_area_level_1"),
                "stateCode": component("administrative_area_level_1", short=True),
                "country": component("country"),
                "countryCode": component("country", short=True),
                "postalCode": component("postal_code"),
                "county": component("administrative_area_level_2"),
                "neighborhood": component("neighborhood"),
            }
        ),
    }
    if (place_id := first_string(row.get("place_id"))) is not None:
        result["placeId"] = place_id
    bound = geometry.get("bounds") or geometry.get("viewport")
    if isinstance(bound, dict):
        northeast, southwest = bound.get("northeast"), bound.get("southwest")
        if isinstance(northeast, dict) and isinstance(southwest, dict):
            north = coordinates(northeast.get("lat"), northeast.get("lng"))
            south = coordinates(southwest.get("lat"), southwest.get("lng"))
            if north is not None and south is not None:
                result["bounds"] = {"northeast": north, "southwest": south}
    return result


class GoogleGeolocation:
    """Fetch normalized results from the Google Maps APIs."""

    distance = staticmethod(haversine_distance)
    secret_definitions = (
        SecretDefinition(
            "GOOGLE_MAPS_API_KEY",
            "Google Maps API key for geocoding, Places, and timezone.",
            help_url="https://developers.google.com/maps/documentation/geocoding/get-api-key",
        ),
    )

    def __init__(
        self,
        *,
        base_url: str = _BASE_URL,
        api_key: str | None = None,
        language: str | None = None,
        region: str | None = None,
        timeout_ms: float = 10000,
    ) -> None:
        self._http = JsonHttpClient(base_url, timeout=timeout_ms / 1000)
        self._api_key = api_key
        self._defaults = {}
        if language:
            self._defaults["language"] = language
        if region:
            self._defaults["region"] = region

    @classmethod
    def from_environment(cls) -> "GoogleGeolocation":
        return cls(
            base_url=os.getenv("GOOGLE_MAPS_BASE_URL", _BASE_URL),
            api_key=os.getenv("GOOGLE_MAPS_API_KEY"),
        )

    async def _fetch(
        self, path: str, *, allow_empty: bool = True, **params: str
    ) -> dict:
        key = (
            self._api_key
            if self._api_key is not None
            else os.getenv("GOOGLE_MAPS_API_KEY")
        )
        if not key:
            raise VendorError(
                "NOT_CONFIGURED", "Set GOOGLE_MAPS_API_KEY to use Google geolocation."
            )
        values = {**self._defaults, **params, "key": key}
        payload = await self._http.get(
            path, {key: value for key, value in values.items() if value}
        )
        if not isinstance(payload, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "Google Maps returned an invalid response."
            )
        status = payload.get("status")
        if status != "OK" and (status != "ZERO_RESULTS" or not allow_empty):
            safe_code = (
                status
                if isinstance(status, str) and status in _KNOWN_STATUSES
                else None
            )
            raise VendorError(
                "UPSTREAM_ERROR",
                "Google Maps rejected the geolocation request.",
                vendor_code=safe_code,
            )
        return payload

    async def _geocode(self, **params: str) -> list[GeoResult]:
        payload = await self._fetch("maps/api/geocode/json", **params)
        return [
            result
            for row in payload.get("results") or []
            if isinstance(row, dict) and (result := _result(row)) is not None
        ]

    async def geocode(self, address: str) -> list[GeoResult]:
        return await self._geocode(address=address)

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        return await self._geocode(latlng=f"{js_string(lat)},{js_string(lng)}")

    async def autocomplete(
        self, query: str, options: AutocompleteOptions | None = None
    ) -> list[PlaceSuggestion]:
        options = options or {}
        params = {"input": query}
        if location := options.get("location"):
            params["location"] = (
                f"{js_string(location['lat'])},{js_string(location['lng'])}"
            )
        if "radius" in options:
            params["radius"] = js_string(options["radius"])
        if countries := options.get("countries"):
            params["components"] = "|".join(
                f"country:{country}" for country in countries
            )
        if language := options.get("language"):
            params["language"] = language
        if token := options.get("sessionToken"):
            params["sessiontoken"] = token
        payload = await self._fetch("maps/api/place/autocomplete/json", **params)
        predictions = payload.get("predictions") or []
        if options.get("limit"):
            predictions = predictions[: options["limit"]]
        result = []
        for item in predictions:
            if (
                not isinstance(item, dict)
                or (place_id := first_string(item.get("place_id"))) is None
            ):
                continue
            formatting = item.get("structured_formatting")
            if not isinstance(formatting, dict):
                formatting = {}
            description = first_string(item.get("description")) or ""
            result.append(
                {
                    "placeId": place_id,
                    "mainText": first_string(formatting.get("main_text"), description)
                    or "",
                    "secondaryText": first_string(formatting.get("secondary_text"))
                    or "",
                    "description": description,
                }
            )
        return result

    async def get_timezone(self, lat: float, lng: float) -> TimezoneInfo:
        payload = await self._fetch(
            "maps/api/timezone/json",
            allow_empty=False,
            location=f"{js_string(lat)},{js_string(lng)}",
            timestamp=str(int(time())),
        )
        zone_id, name = (
            text(payload.get("timeZoneId")),
            text(payload.get("timeZoneName")),
        )
        raw, dst = number(payload.get("rawOffset")), number(payload.get("dstOffset"))
        if not zone_id or not name or raw is None or dst is None:
            raise VendorError(
                "UPSTREAM_ERROR", "Google Maps returned an invalid timezone."
            )
        return {
            "timeZoneId": zone_id,
            "timeZoneName": name,
            "rawOffset": raw,
            "dstOffset": dst,
        }
