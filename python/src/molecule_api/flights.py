"""Application-scoped flight search and offer pricing."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "flights"
type CabinClass = Literal["economy", "premium-economy", "business", "first"]
type TravelerType = Literal["adult", "child", "held-infant", "seated-infant"]


class SegmentEndpoint(TypedDict):
    airport: str
    at: str
    terminal: NotRequired[str | None]


class Segment(TypedDict):
    departure: SegmentEndpoint
    arrival: SegmentEndpoint
    carrier: str
    flightNumber: str
    aircraft: NotRequired[str | None]
    duration: NotRequired[str | None]


class FlightOffer(TypedDict):
    id: str
    price: float
    currency: str
    segments: list[Segment]
    duration: str


class TravelerPricing(TypedDict):
    travelerId: str
    travelerType: TravelerType
    price: float
    cabin: NotRequired[CabinClass | None]


class FlightOfferDetail(FlightOffer):
    travelerPricings: NotRequired[list[TravelerPricing] | None]


class PricingResult(TypedDict):
    offerId: str
    price: float
    currency: str
    travelerPricings: NotRequired[list[TravelerPricing] | None]
    pricedAt: datetime


class SearchFlightsOptions(TypedDict):
    origin: str
    destination: str
    departureDate: str
    returnDate: NotRequired[str]
    adults: NotRequired[int]
    children: NotRequired[int]
    infants: NotRequired[int]
    cabin: NotRequired[CabinClass]
    maxResults: NotRequired[int]


@runtime_checkable
class FlightsProvider(Protocol):
    async def search_flights(
        self, options: SearchFlightsOptions
    ) -> list[FlightOffer]: ...
    async def get_offer(self, offer_id: str) -> FlightOfferDetail: ...
    async def price_offer(self, offer_id: str) -> PricingResult: ...


class Flights:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: FlightsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> FlightsProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, FlightsProvider):
            raise TypeError("The flights bond must implement FlightsProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def search_flights(self, options: SearchFlightsOptions) -> list[FlightOffer]:
        return await self.get_provider().search_flights(options)

    async def get_offer(self, offer_id: str) -> FlightOfferDetail:
        return await self.get_provider().get_offer(offer_id)

    async def price_offer(self, offer_id: str) -> PricingResult:
        return await self.get_provider().price_offer(offer_id)
