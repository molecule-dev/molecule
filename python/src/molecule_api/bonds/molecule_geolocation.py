"""Molecule hosted geocoding with private-network credential handling."""

import os
import re
from typing import cast

from molecule_api.bonds.geo_data import haversine_distance
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import (
    DEFAULT_SERVICES_URL,
    MOLECULE_API_KEY_DEFINITION,
    SERVICE_ERROR_KEYS,
    MoleculeServiceError,
    validate_services_url,
)
from molecule_api.geolocation import GeoResult
from molecule_api.js_values import JS_SPACE_CLASS

GEOCODING_SERVICE_LIMITS = {"maxAddressChars": 300, "maxLat": 90, "maxLng": 180}
_BLANK_ADDRESS = re.compile(rf"[{JS_SPACE_CLASS}]*")
_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:maps scope.",
    402: "The project's geocoding allowance is exhausted.",
    413: "Addresses are limited to 300 characters.",
    429: "The project is making too many requests. Retry after the rate limit.",
    503: "The geocoding service is temporarily unavailable.",
}


class MoleculeGeolocation:
    """Use a project API key for the hosted geocoding and reverse services."""

    name = "molecule"
    distance = staticmethod(haversine_distance)
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 15000,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("MOLECULE_API_KEY")
        base = (
            services_url
            if services_url is not None
            else os.getenv("MOLECULE_SERVICES_URL", DEFAULT_SERVICES_URL)
        )
        self._http = JsonHttpClient(
            validate_services_url(base),
            timeout=timeout_ms / 1000,
            known_error_codes=SERVICE_ERROR_KEYS,
            error_code_fields=("errorKey", "code"),
        )

    async def geocode(self, address: str) -> list[GeoResult]:
        if not isinstance(address, str) or _BLANK_ADDRESS.fullmatch(address):
            raise MoleculeServiceError(
                "The address must be non-empty text.",
                400,
                "hostedServices.error.invalidInput",
            )
        length = len(address.encode("utf-16-le", errors="surrogatepass")) // 2
        if length > GEOCODING_SERVICE_LIMITS["maxAddressChars"]:
            raise MoleculeServiceError(
                f"The address is {length} characters. {_HINTS[413]}",
                413,
                "hostedServices.error.inputTooLarge",
            )
        return await self._request("geocode", {"address": address})

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        for axis, value, limit in (
            ("lat", lat, GEOCODING_SERVICE_LIMITS["maxLat"]),
            ("lng", lng, GEOCODING_SERVICE_LIMITS["maxLng"]),
        ):
            if type(value) not in (int, float) or not -limit <= value <= limit:
                raise MoleculeServiceError(
                    f'"{axis}" must be a number between -{limit} and {limit}.',
                    400,
                    "hostedServices.error.invalidInput",
                )
        return await self._request("reverse", {"lat": lat, "lng": lng})

    async def _request(
        self, operation: str, body: dict[str, object]
    ) -> list[GeoResult]:
        if not self._key:
            raise MoleculeServiceError(
                "Set MOLECULE_API_KEY to use Molecule geocoding.",
                401,
                "hostedServices.error.tokenInvalid",
            )
        try:
            _, payload = await self._http.post(
                f"geocoding/{operation}", body, {"Authorization": f"Bearer {self._key}"}
            )
        except VendorError as error:
            status = error.status or 502
            message = _HINTS.get(
                status, f"The geocoding service answered HTTP {status}."
            )
            raise MoleculeServiceError(
                message,
                status,
                error.vendor_code,
                retry_after_seconds=error.retry_after_seconds,
            ) from None
        except (ValueError, UnicodeError):
            raise MoleculeServiceError(
                "The geocoding request could not be sent.", 502
            ) from None
        if not isinstance(payload, list) or any(
            not isinstance(item, dict) for item in payload
        ):
            raise MoleculeServiceError(
                "The geocoding service returned an invalid response.", 502
            )
        return cast(list[GeoResult], payload)
