"""Shippo multi-piece shipment, label, refund, and tracking bond."""

from collections.abc import Mapping
from decimal import Decimal

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.shipping_http import (
    COMMON_CARRIERS,
    ShippingHttp,
    address_payload,
    date_value,
    entries,
    event,
    fields,
    path_id,
    rate_identifier,
    required_text,
    text,
)
from molecule_api.shipping import (
    Parcel,
    Shipment,
    ShipmentQuote,
    ShippingLabel,
    ShippingRate,
    TrackingStatus,
    TrackingStatusCode,
)

_STATUS: dict[str, TrackingStatusCode] = {
    "PRE_TRANSIT": "pre_transit",
    "TRANSIT": "in_transit",
    "OUT_FOR_DELIVERY": "out_for_delivery",
    "DELIVERED": "delivered",
    "AVAILABLE_FOR_PICKUP": "available_for_pickup",
    "RETURNED": "return_to_sender",
    "FAILURE": "failure",
    "CANCELLED": "failure",
    "ERROR": "failure",
}


def _status(value: object) -> TrackingStatusCode:
    return _STATUS.get(text(value).upper(), "unknown")


def _measurement(value: float) -> str:
    if value == 0:
        return "0"
    decimal = Decimal(str(value))
    if not decimal.is_finite():
        raise ValueError("Parcel dimensions and weight must be finite.")
    if abs(value) < 1e-6 or abs(value) >= 1e21:
        leading, exponent = format(decimal.normalize(), "e").split("e")
        return f"{leading}e{int(exponent):+d}"
    result = format(decimal, "f")
    return result.rstrip("0").rstrip(".") if "." in result else result


def _parcel(parcel: Parcel) -> dict[str, str]:
    return {
        "length": _measurement(parcel["length"]),
        "width": _measurement(parcel["width"]),
        "height": _measurement(parcel["height"]),
        "weight": _measurement(parcel["weight"]),
        "distance_unit": parcel.get("distanceUnit", "in"),
        "mass_unit": parcel.get("massUnit", "lb"),
    }


def _rate(raw: Mapping[str, object]) -> ShippingRate:
    service = fields(raw.get("servicelevel"))
    rate: ShippingRate = {
        "carrier": text(raw.get("provider")).lower(),
        "service": text(service.get("name"), text(service.get("token"))),
        "amount": {
            "amount": text(raw.get("amount")),
            "currency": text(raw.get("currency")),
        },
        "rateId": required_text(raw.get("object_id")),
    }
    days = raw.get("estimated_days")
    if isinstance(days, (int, float)) and not isinstance(days, bool):
        rate["deliveryEstimate"] = {"businessDays": days}
    return rate


class Shippo(ShippingHttp):
    prefix = "SHIPPO"
    default_url = "https://api.goshippo.com"
    carriers = (*COMMON_CARRIERS, "purolator")

    def _authorization(self, key: str) -> str:
        return f"ShippoToken {key}"

    async def create_shipment(self, shipment: Shipment) -> ShipmentQuote:
        parcels = shipment["parcels"]
        if not parcels:
            raise ValueError("create_shipment requires at least one parcel.")
        raw = await self._request(
            "POST",
            "/shipments/",
            {
                "address_from": address_payload(shipment["from"]),
                "address_to": address_payload(shipment["to"]),
                "parcels": [_parcel(parcel) for parcel in parcels],
                "async": False,
            },
        )
        return {
            "shipmentId": required_text(raw.get("object_id")),
            "rates": [_rate(rate) for rate in entries(raw.get("rates"))],
        }

    async def create_label(self, shipment_id: str, rate: ShippingRate) -> ShippingLabel:
        raw = await self._request(
            "POST",
            "/transactions/",
            {"rate": rate_identifier(rate), "label_file_type": "PDF", "async": False},
        )
        status = text(raw.get("status"))
        if status and status.upper() != "SUCCESS":
            raise VendorError("UPSTREAM_ERROR", "Shippo transaction failed.")
        return {
            "id": required_text(raw.get("object_id")),
            "trackingNumber": text(raw.get("tracking_number")),
            "labelUrl": text(raw.get("label_url")),
            "carrier": rate["carrier"].lower(),
            "service": rate["service"],
            "amount": rate["amount"],
        }

    async def void_label(self, label_id: str) -> None:
        await self._request(
            "POST",
            "/refunds/",
            {"transaction": label_id, "async": False},
            read_response=False,
        )

    async def track_package(self, carrier: str, tracking_number: str) -> TrackingStatus:
        raw = await self._request(
            "GET", f"/tracks/{path_id(carrier.lower())}/{path_id(tracking_number)}"
        )
        result: TrackingStatus = {
            "carrier": text(raw.get("carrier")).lower(),
            "trackingNumber": text(raw.get("tracking_number")),
            "status": _status(fields(raw.get("tracking_status")).get("status")),
            "events": [
                event(
                    timestamp=entry.get("status_date"),
                    status=_status(entry.get("status")),
                    description=entry.get("status_details"),
                    location=entry.get("location"),
                )
                for entry in entries(raw.get("tracking_history"))
            ],
        }
        if latest := date_value(raw.get("eta")):
            result["estimatedDelivery"] = {"latest": latest}
        return result
