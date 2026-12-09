"""Application-scoped search for trip options, destination activities, and cars."""

from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.flights import SegmentEndpoint
from molecule_api.hotels import GeoLocation

BOND_TYPE = "travel"


class TravelerCounts(TypedDict, total=False):
    adults: int
    children: int
    infants: int


class MoneyAmount(TypedDict):
    total: float
    currency: str


class FlightSegment(TypedDict):
    departure: SegmentEndpoint
    arrival: SegmentEndpoint
    carrier: str
    flightNumber: str
    duration: NotRequired[str | None]


class FlightOffer(TypedDict):
    id: str
    price: MoneyAmount
    segments: list[FlightSegment]
    duration: str


class HotelOffer(TypedDict):
    id: str
    hotelId: str
    name: str
    price: MoneyAmount
    checkInDate: str
    checkOutDate: str
    rating: NotRequired[float]
    roomDescription: NotRequired[str]
    refundable: NotRequired[bool]


class CarOffer(TypedDict):
    id: str
    vendor: str
    vehicleDescription: str
    price: MoneyAmount
    pickupLocation: str
    pickupAt: str
    returnAt: str
    unlimitedMileage: NotRequired[bool]


class ActivityOffer(TypedDict):
    id: str
    name: str
    price: MoneyAmount
    description: NotRequired[str]
    location: NotRequired[GeoLocation]
    pictureUrl: NotRequired[str]
    bookingUrl: NotRequired[str]
    minimumDuration: NotRequired[str]


class SearchTripOptions(TypedDict):
    origin: str
    destination: str
    departureDate: str
    returnDate: NotRequired[str]
    travelers: NotRequired[TravelerCounts]
    includeFlights: NotRequired[bool]
    includeHotels: NotRequired[bool]
    includeCars: NotRequired[bool]
    includeActivities: NotRequired[bool]
    maxResultsPerCategory: NotRequired[int]


class DateRange(TypedDict):
    start: str
    end: str


class SearchActivitiesOptions(TypedDict):
    destination: str | GeoLocation
    dates: NotRequired[DateRange]
    maxResults: NotRequired[int]


class SearchCarsOptions(TypedDict):
    pickupLocation: str
    pickupDate: str
    returnDate: str
    dropoffLocation: NotRequired[str]
    maxResults: NotRequired[int]


class TripSearchResult(TypedDict):
    flights: list[FlightOffer]
    hotels: list[HotelOffer]
    cars: list[CarOffer]
    activities: list[ActivityOffer]


@runtime_checkable
class TravelProvider(Protocol):
    async def search_trip_options(
        self, options: SearchTripOptions
    ) -> TripSearchResult: ...
    async def search_activities(
        self, options: SearchActivitiesOptions
    ) -> list[ActivityOffer]: ...
    async def search_cars(self, options: SearchCarsOptions) -> list[CarOffer]: ...


class Travel:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: TravelProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> TravelProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, TravelProvider):
            raise TypeError("The travel bond must implement TravelProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def search_trip_options(self, options: SearchTripOptions) -> TripSearchResult:
        return await self.get_provider().search_trip_options(options)

    async def search_activities(
        self, options: SearchActivitiesOptions
    ) -> list[ActivityOffer]:
        return await self.get_provider().search_activities(options)

    async def search_cars(self, options: SearchCarsOptions) -> list[CarOffer]:
        return await self.get_provider().search_cars(options)
