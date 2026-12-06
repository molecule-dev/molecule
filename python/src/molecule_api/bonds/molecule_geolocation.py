"""Molecule hosted geocoding with private-network credential handling."""

import os
from ipaddress import ip_address, ip_network
from typing import cast
from urllib.parse import urlsplit

from molecule_api.bonds.geo_data import coordinates, haversine_distance
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.geolocation import GeoResult
from molecule_api.secrets import SecretDefinition

DEFAULT_SERVICES_URL = "https://api.molecule.dev/api/v1/services"
GEOCODING_SERVICE_LIMITS = {"maxAddressChars": 300, "maxLat": 90, "maxLng": 180}
_PRIVATE = tuple(
    ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)
_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:maps scope.",
    402: "The project's geocoding allowance is exhausted.",
    413: "Addresses are limited to 300 characters.",
    429: "The project is making too many requests. Retry after the rate limit.",
    503: "The geocoding service is temporarily unavailable.",
}
_ERROR_KEYS = frozenset(
    {
        "hostedServices.error.invalidInput",
        "hostedServices.error.inputTooLarge",
        "hostedServices.error.tokenInvalid",
        "broker.error.budgetExceeded",
        "broker.error.rateLimited",
        "broker.error.disabled",
        "broker.error.scopeInsufficient",
    }
)


class MoleculeServiceError(Exception):
    """Report a project service refusal without including credentials."""

    def __init__(
        self,
        message: str,
        status: int,
        error_key: str | None = None,
        *,
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.error_key = error_key
        self.retry_after_seconds = retry_after_seconds


def _private_http(host: str) -> bool:
    if host == "localhost" or host.endswith(".docker.internal"):
        return True
    try:
        address = ip_address(host)
    except ValueError:
        return False
    return address.is_loopback or any(address in network for network in _PRIVATE)


def _validate_services_url(url: str) -> str:
    try:
        parsed = urlsplit(url)
    except ValueError:
        raise ValueError(
            "MOLECULE_SERVICES_URL must be an absolute HTTPS URL."
        ) from None
    if parsed.scheme == "https" and parsed.hostname:
        return url
    if parsed.scheme == "http" and parsed.hostname and _private_http(parsed.hostname):
        return url
    raise ValueError("MOLECULE_SERVICES_URL requires HTTPS or a private HTTP endpoint.")


class MoleculeGeolocation:
    """Use a project API key for the hosted geocoding and reverse services."""

    name = "molecule"
    distance = staticmethod(haversine_distance)
    secret_definitions = (
        SecretDefinition(
            "MOLECULE_API_KEY",
            "molecule.dev project API key — Create one for your project with `mlcl apikey create --project <id> --name <name>` (keys start with mk_).",
            help_url="https://www.molecule.dev",
            example="mk_...",
        ),
    )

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
            _validate_services_url(base),
            timeout=timeout_ms / 1000,
            known_error_codes=_ERROR_KEYS,
            error_code_fields=("errorKey", "code"),
        )

    async def geocode(self, address: str) -> list[GeoResult]:
        if not isinstance(address, str) or not address.strip():
            raise MoleculeServiceError(
                "The address must be non-empty text.",
                400,
                "hostedServices.error.invalidInput",
            )
        if (
            len(address.encode("utf-16-le", errors="surrogatepass")) // 2
            > GEOCODING_SERVICE_LIMITS["maxAddressChars"]
        ):
            raise MoleculeServiceError(
                _HINTS[413], 413, "hostedServices.error.inputTooLarge"
            )
        return await self._request("geocode", {"address": address})

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        if (
            type(lat) not in (int, float)
            or type(lng) not in (int, float)
            or coordinates(lat, lng) is None
        ):
            raise MoleculeServiceError(
                "Latitude and longitude are out of range.",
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
