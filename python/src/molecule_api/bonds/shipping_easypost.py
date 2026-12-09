"""EasyPost shipment, rate, label, refund, and tracking bond."""

from base64 import b64encode
from collections.abc import Mapping
from math import floor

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
    DeliveryEstimate,
    Parcel,
    Shipment,
    ShipmentQuote,
    ShippingLabel,
    ShippingRate,
    TrackingStatus,
    TrackingStatusCode,
)

_STATUS: dict[str, TrackingStatusCode] = {
    "pre_transit": "pre_transit",
    "in_transit": "in_transit",
    "out_for_delivery": "out_for_delivery",
    "delivered": "delivered",
    "available_for_pickup": "available_for_pickup",
    "return_to_sender": "return_to_sender",
    "failure": "failure",
    "cancelled": "failure",
    "error": "failure",
}
_GRAMS_PER_OUNCE = 28.3495


def _status(value: object) -> TrackingStatusCode:
    return _STATUS.get(text(value).lower(), "unknown")


def _round(value: float) -> float:
    return floor(value * 10_000 + 0.5) / 10_000


def _parcel(parcel: Parcel) -> dict[str, float]:
    distance = parcel.get("distanceUnit", "in")
    mass = parcel.get("massUnit", "lb")
    divisors = {"in": 1, "cm": 2.54}
    if distance not in divisors:
        raise ValueError('Unsupported distanceUnit. Expected "in" or "cm".')
    if mass not in {"lb", "oz", "kg", "g"}:
        raise ValueError('Unsupported massUnit. Expected "lb", "oz", "kg", or "g".')
    weight = parcel["weight"]
    if mass == "lb":
        weight *= 16
    elif mass == "kg":
        weight = weight * 1000 / _GRAMS_PER_OUNCE
    elif mass == "g":
        weight /= _GRAMS_PER_OUNCE
    divisor = divisors[distance]
    return {
        "length": _round(parcel["length"] / divisor),
        "width": _round(parcel["width"] / divisor),
        "height": _round(parcel["height"] / divisor),
        "weight": _round(weight),
    }


def _rate(raw: Mapping[str, object]) -> ShippingRate:
    rate: ShippingRate = {
        "carrier": text(raw.get("carrier")).lower(),
        "service": text(raw.get("service")),
        "amount": {
            "amount": text(raw.get("rate")),
            "currency": text(raw.get("currency")),
        },
        "rateId": required_text(raw.get("id")),
    }
    estimate: DeliveryEstimate = {}
    days = raw.get("delivery_days")
    if days is None:
        days = raw.get("est_delivery_days")
    if isinstance(days, (int, float)) and not isinstance(days, bool):
        estimate["businessDays"] = days
    if latest := date_value(raw.get("delivery_date")):
        estimate["latest"] = latest
    if estimate:
        rate["deliveryEstimate"] = estimate
    return rate


class EasyPost(ShippingHttp):
    prefix = "EASYPOST"
    default_url = "https://api.easypost.com/v2"
    carriers = (*COMMON_CARRIERS, "amazon_mws")

    def _authorization(self, key: str) -> str:
        return "Basic " + b64encode((key + ":").encode()).decode("ascii")

    async def create_shipment(self, shipment: Shipment) -> ShipmentQuote:
        parcels = shipment["parcels"]
        if not parcels:
            raise ValueError("create_shipment requires at least one parcel.")
        if len(parcels) != 1:
            raise ValueError(
                f"EasyPost supports a single parcel per shipment. Received {len(parcels)}."
            )
        raw = await self._request(
            "POST",
            "/shipments",
            {
                "shipment": {
                    "to_address": address_payload(shipment["to"]),
                    "from_address": address_payload(shipment["from"]),
                    "parcel": _parcel(parcels[0]),
                }
            },
        )
        return {
            "shipmentId": required_text(raw.get("id")),
            "rates": [_rate(rate) for rate in entries(raw.get("rates"))],
        }

    async def create_label(self, shipment_id: str, rate: ShippingRate) -> ShippingLabel:
        raw = await self._request(
            "POST",
            f"/shipments/{path_id(shipment_id)}/buy",
            {"rate": {"id": rate_identifier(rate)}},
        )
        selected = fields(raw.get("selected_rate"))
        amount = (
            {
                "amount": text(selected.get("rate")),
                "currency": text(selected.get("currency")),
            }
            if selected
            else rate["amount"]
        )
        return {
            "id": required_text(raw.get("id")),
            "trackingNumber": text(raw.get("tracking_code")),
            "labelUrl": text(fields(raw.get("postage_label")).get("label_url")),
            "carrier": text(selected.get("carrier"), rate["carrier"]).lower(),
            "service": text(selected.get("service"), rate["service"]),
            "amount": amount,
        }

    async def void_label(self, label_id: str) -> None:
        await self._request(
            "POST", f"/shipments/{path_id(label_id)}/refund", read_response=False
        )

    async def track_package(self, carrier: str, tracking_number: str) -> TrackingStatus:
        raw = await self._request(
            "POST",
            "/trackers",
            {"tracker": {"carrier": carrier, "tracking_code": tracking_number}},
        )
        result: TrackingStatus = {
            "carrier": text(raw.get("carrier")).lower(),
            "trackingNumber": text(raw.get("tracking_code")),
            "status": _status(raw.get("status")),
            "events": [
                event(
                    timestamp=entry.get("datetime"),
                    status=_status(entry.get("status")),
                    description=entry.get("message"),
                    location=entry.get("tracking_location"),
                )
                for entry in entries(raw.get("tracking_details"))
            ],
        }
        if latest := date_value(raw.get("est_delivery_date")):
            result["estimatedDelivery"] = {"latest": latest}
        return result
