"""Application-scoped hotel search, offers, and bookings."""

from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "hotels"


class GeoLocation(TypedDict):
    lat: float
    lon: float
    radius: NotRequired[float]


class HotelOffersCriteria(TypedDict):
    checkInDate: str
    checkOutDate: str
    adults: NotRequired[int]


class HotelSearchCriteria(HotelOffersCriteria):
    cityCode: NotRequired[str]
    location: NotRequired[GeoLocation]
    rooms: NotRequired[int]
    ratings: NotRequired[list[int]]


class HotelAddress(TypedDict, total=False):
    countryCode: str
    cityName: str
    line: str
    postalCode: str


class HotelPrice(TypedDict):
    total: float
    currency: str


class HotelSearchResult(TypedDict):
    hotelId: str
    name: str
    cityCode: NotRequired[str]
    rating: NotRequired[float]
    latitude: NotRequired[float]
    longitude: NotRequired[float]
    address: NotRequired[HotelAddress]
    distance: NotRequired[float]
    fromPrice: NotRequired[HotelPrice]


class HotelOffer(TypedDict):
    offerId: str
    hotelId: str
    checkInDate: str
    checkOutDate: str
    price: HotelPrice
    roomDescription: NotRequired[str]
    adults: NotRequired[float]
    refundable: NotRequired[bool]
    rateCode: NotRequired[str]


class HotelGuestInfo(TypedDict):
    firstName: str
    lastName: str
    email: str
    phone: NotRequired[str]


class HotelBooking(TypedDict):
    bookingId: str
    hotelId: str
    offerId: str
    price: HotelPrice
    checkInDate: str
    checkOutDate: str
    guest: HotelGuestInfo
    confirmationNumber: NotRequired[str]


@runtime_checkable
class HotelsProvider(Protocol):
    async def search_hotels(
        self, criteria: HotelSearchCriteria
    ) -> list[HotelSearchResult]: ...
    async def get_hotel_offers(
        self, hotel_id: str, criteria: HotelOffersCriteria
    ) -> list[HotelOffer]: ...
    async def book_hotel(
        self, offer_id: str, guest: HotelGuestInfo
    ) -> HotelBooking: ...


class Hotels:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: HotelsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> HotelsProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, HotelsProvider):
            raise TypeError("The hotels bond must implement HotelsProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def search_hotels(
        self, criteria: HotelSearchCriteria
    ) -> list[HotelSearchResult]:
        return await self.get_provider().search_hotels(criteria)

    async def get_hotel_offers(
        self, hotel_id: str, criteria: HotelOffersCriteria
    ) -> list[HotelOffer]:
        return await self.get_provider().get_hotel_offers(hotel_id, criteria)

    async def book_hotel(self, offer_id: str, guest: HotelGuestInfo) -> HotelBooking:
        return await self.get_provider().book_hotel(offer_id, guest)
