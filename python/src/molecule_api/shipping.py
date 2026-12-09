"""Application-scoped carrier quotes, labels, refunds, and package tracking."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "shipping"
type TrackingStatusCode = Literal[
    "pre_transit",
    "in_transit",
    "out_for_delivery",
    "delivered",
    "available_for_pickup",
    "return_to_sender",
    "failure",
    "unknown",
]


class ShippingAddress(TypedDict):
    street1: str
    city: str
    postalCode: str
    country: str
    name: NotRequired[str]
    company: NotRequired[str]
    street2: NotRequired[str]
    state: NotRequired[str]
    phone: NotRequired[str]
    email: NotRequired[str]


class Parcel(TypedDict):
    length: float
    width: float
    height: float
    weight: float
    distanceUnit: NotRequired[Literal["in", "cm"]]
    massUnit: NotRequired[Literal["lb", "oz", "kg", "g"]]


class MonetaryAmount(TypedDict):
    amount: str
    currency: str


class DeliveryEstimate(TypedDict, total=False):
    earliest: datetime
    latest: datetime
    businessDays: float


Shipment = TypedDict(
    "Shipment",
    {
        "from": ShippingAddress,
        "to": ShippingAddress,
        "parcels": list[Parcel],
        "serviceLevel": NotRequired[str],
        "declaredValue": NotRequired[MonetaryAmount],
    },
)


class ShippingRate(TypedDict):
    carrier: str
    service: str
    amount: MonetaryAmount
    deliveryEstimate: NotRequired[DeliveryEstimate]
    rateId: NotRequired[str]


class ShipmentQuote(TypedDict):
    shipmentId: str
    rates: list[ShippingRate]


class ShippingLabel(TypedDict):
    id: str
    trackingNumber: str
    labelUrl: str
    carrier: str
    service: str
    amount: NotRequired[MonetaryAmount]


class TrackingEvent(TypedDict):
    timestamp: datetime
    status: TrackingStatusCode
    description: str
    location: NotRequired[str]


class TrackingStatus(TypedDict):
    carrier: str
    trackingNumber: str
    status: TrackingStatusCode
    events: list[TrackingEvent]
    estimatedDelivery: NotRequired[DeliveryEstimate]


@runtime_checkable
class ShippingProvider(Protocol):
    async def list_supported_carriers(self) -> list[str]: ...
    async def create_shipment(self, shipment: Shipment) -> ShipmentQuote: ...
    async def get_rates(self, shipment: Shipment) -> list[ShippingRate]: ...
    async def create_label(
        self, shipment_id: str, rate: ShippingRate
    ) -> ShippingLabel: ...
    async def void_label(self, label_id: str) -> None: ...
    async def track_package(
        self, carrier: str, tracking_number: str
    ) -> TrackingStatus: ...


class Shipping:
    """Resolve each shipment operation through the current application bond."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ShippingProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> ShippingProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, ShippingProvider):
            raise TypeError("The shipping bond must implement ShippingProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def list_supported_carriers(self) -> list[str]:
        return await self.get_provider().list_supported_carriers()

    async def create_shipment(self, shipment: Shipment) -> ShipmentQuote:
        return await self.get_provider().create_shipment(shipment)

    async def get_rates(self, shipment: Shipment) -> list[ShippingRate]:
        return await self.get_provider().get_rates(shipment)

    async def create_label(self, shipment_id: str, rate: ShippingRate) -> ShippingLabel:
        return await self.get_provider().create_label(shipment_id, rate)

    async def void_label(self, label_id: str) -> None:
        await self.get_provider().void_label(label_id)

    async def track_package(self, carrier: str, tracking_number: str) -> TrackingStatus:
        return await self.get_provider().track_package(carrier, tracking_number)
