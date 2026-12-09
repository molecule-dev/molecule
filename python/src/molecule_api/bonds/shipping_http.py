"""Shared wire helpers for the shipping providers."""

import os
from abc import ABC, abstractmethod
from collections.abc import Mapping
from datetime import UTC, datetime
from math import isfinite
from typing import Self
from urllib.parse import quote

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.shipping import (
    Shipment,
    ShipmentQuote,
    ShippingAddress,
    ShippingRate,
    TrackingEvent,
    TrackingStatusCode,
)

COMMON_CARRIERS = (
    "usps",
    "ups",
    "fedex",
    "dhl_express",
    "dhl_ecommerce",
    "canada_post",
    "royal_mail",
    "australia_post",
    "aramex",
    "on_trac",
    "lasership",
)
_EPOCH = datetime.fromtimestamp(0, UTC)


def address_payload(address: ShippingAddress) -> dict[str, object]:
    payload: dict[str, object] = dict(address)
    payload["zip"] = payload.pop("postalCode")
    return payload


def path_id(value: str) -> str:
    return value.replace(".", "%2E") if value in (".", "..") else quote(value, safe="")


def fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def entries(value: object) -> list[Mapping[str, object]]:
    return (
        [entry for entry in value if isinstance(entry, Mapping)]
        if isinstance(value, list)
        else []
    )


def text(value: object, default: str = "") -> str:
    return value if isinstance(value, str) else default


def required_text(value: object) -> str:
    if not isinstance(value, str) or not value:
        raise VendorError(
            "UPSTREAM_ERROR",
            "Shipping provider returned a response without a required identifier.",
        )
    return value


def date_value(value: object) -> datetime | None:
    if isinstance(value, str) and value:
        try:
            stamp = datetime.fromisoformat(value)
            return stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)
        except (ValueError, OverflowError):
            return None
    return None


def event(
    *,
    timestamp: object,
    status: TrackingStatusCode,
    description: object,
    location: object,
) -> TrackingEvent:
    data = fields(location)
    place = ", ".join(
        part for key in ("city", "state", "country") if (part := text(data.get(key)))
    )
    result: TrackingEvent = {
        "timestamp": date_value(timestamp) or _EPOCH,
        "status": status,
        "description": text(description),
    }
    if place:
        result["location"] = place
    return result


def rate_identifier(rate: ShippingRate) -> str:
    if rate_id := rate.get("rateId"):
        return rate_id
    raise ValueError("create_label requires the rateId from a prior shipment quote.")


class ShippingHttp(ABC):
    prefix: str
    default_url: str
    carriers: tuple[str, ...]

    def __init__(
        self,
        *,
        api_key: str | None = None,
        api_url: str | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        if not isfinite(timeout_ms) or timeout_ms <= 0:
            raise ValueError("Shipping timeout must be positive and finite.")
        self._api_key = api_key
        try:
            url = validate_services_url(
                api_url or os.getenv(f"{self.prefix}_API_URL") or self.default_url
            )
            self._http = JsonHttpClient(url, timeout=timeout_ms / 1000)
        except ValueError:
            raise ValueError(
                f"{self.prefix}_API_URL requires HTTPS or a private HTTP endpoint without credentials."
            ) from None

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    @abstractmethod
    def _authorization(self, key: str) -> str: ...

    @abstractmethod
    async def create_shipment(self, shipment: Shipment) -> ShipmentQuote: ...

    async def _request(
        self,
        method: str,
        path: str,
        body: dict[str, object] | None = None,
        *,
        read_response: bool = True,
    ) -> Mapping[str, object]:
        variable = f"{self.prefix}_API_KEY"
        key = self._api_key if self._api_key is not None else os.getenv(variable)
        if not key:
            raise ValueError(f"{variable} is not configured.")
        _, raw = await self._http.request(
            method,
            path,
            body=body,
            headers={"Authorization": self._authorization(key)},
            read_response=read_response,
        )
        if not read_response:
            return {}
        if not isinstance(raw, Mapping):
            raise VendorError(
                "UPSTREAM_ERROR", "Shipping provider returned an invalid JSON object."
            )
        return raw

    async def list_supported_carriers(self) -> list[str]:
        return list(self.carriers)

    async def get_rates(self, shipment: Shipment) -> list[ShippingRate]:
        return (await self.create_shipment(shipment))["rates"]
