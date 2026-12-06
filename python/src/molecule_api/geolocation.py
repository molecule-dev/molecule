"""Normalized geocoding, distance, place suggestions, and timezone contracts."""

from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "geolocation"
type DistanceUnit = Literal["km", "mi"]


class LatLng(TypedDict):
    lat: float
    lng: float


class AddressComponents(TypedDict, total=False):
    streetNumber: str
    street: str
    city: str
    state: str
    stateCode: str
    country: str
    countryCode: str
    postalCode: str
    county: str
    neighborhood: str


class Bounds(TypedDict):
    northeast: LatLng
    southwest: LatLng


class GeoResult(LatLng):
    formattedAddress: str
    components: AddressComponents
    placeId: NotRequired[str]
    bounds: NotRequired[Bounds]


class AutocompleteOptions(TypedDict, total=False):
    location: LatLng
    radius: float
    countries: list[str]
    limit: int
    language: str
    sessionToken: str


class PlaceSuggestion(TypedDict):
    placeId: str
    mainText: str
    secondaryText: str
    description: str
    location: NotRequired[LatLng]


class TimezoneInfo(TypedDict):
    timeZoneId: str
    timeZoneName: str
    rawOffset: float
    dstOffset: float


@runtime_checkable
class GeolocationProvider(Protocol):
    async def geocode(self, address: str) -> list[GeoResult]: ...
    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]: ...
    def distance(
        self, origin: LatLng, destination: LatLng, unit: DistanceUnit = "km"
    ) -> float: ...


class Geolocation:
    """Resolve geocoding operations through the active provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: GeolocationProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> GeolocationProvider:
        return self.bonds.require(BOND_TYPE, as_type=GeolocationProvider)

    async def geocode(self, address: str) -> list[GeoResult]:
        return await self.get_provider().geocode(address)

    async def reverse_geocode(self, lat: float, lng: float) -> list[GeoResult]:
        return await self.get_provider().reverse_geocode(lat, lng)

    def distance(
        self, origin: LatLng, destination: LatLng, unit: DistanceUnit = "km"
    ) -> float:
        return self.get_provider().distance(origin, destination, unit)

    async def autocomplete(
        self, query: str, options: AutocompleteOptions | None = None
    ) -> list[PlaceSuggestion]:
        autocomplete = getattr(self.get_provider(), "autocomplete", None)
        if not callable(autocomplete):
            raise NotImplementedError(
                "The bonded geolocation provider does not support autocomplete."
            )
        return await autocomplete(query, options)

    async def get_timezone(self, lat: float, lng: float) -> TimezoneInfo:
        get_timezone = getattr(self.get_provider(), "get_timezone", None)
        if not callable(get_timezone):
            raise NotImplementedError(
                "The bonded geolocation provider does not support timezone lookups."
            )
        return await get_timezone(lat, lng)
