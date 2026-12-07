"""Amadeus hotel discovery and offer enrichment."""

import re
from collections.abc import Mapping
from itertools import batched

from molecule_api.bonds.amadeus_http import (
    AmadeusError,
    AmadeusHttp,
    number,
    object_fields,
    object_list,
    text,
)
from molecule_api.hotels import (
    HotelAddress,
    HotelBooking,
    HotelGuestInfo,
    HotelOffer,
    HotelOffersCriteria,
    HotelSearchCriteria,
    HotelSearchResult,
)

_OFFERS = "/v3/shopping/hotel-offers"
_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _address(value: object) -> HotelAddress:
    source = object_fields(value)
    result: HotelAddress = {}
    if country := text(source.get("countryCode")):
        result["countryCode"] = country
    if city := text(source.get("cityName")):
        result["cityName"] = city
    if code := text(source.get("postalCode")):
        result["postalCode"] = code
    lines = source.get("lines")
    if isinstance(lines, list) and (
        line := ", ".join(entry for entry in lines if isinstance(entry, str) and entry)
    ):
        result["line"] = line
    return result


def _source_number(value: object) -> float | None:
    return number(value) if isinstance(value, (int, float)) else None


def _location(row: Mapping[str, object]) -> HotelSearchResult | None:
    hotel_id = text(row.get("hotelId"))
    if not hotel_id:
        return None
    result: HotelSearchResult = {
        "hotelId": hotel_id,
        "name": text(row.get("name"), hotel_id),
    }
    if code := text(row.get("iataCode")):
        result["cityCode"] = code
    if (rating := number(row.get("rating"))) is not None:
        result["rating"] = rating
    geo = object_fields(row.get("geoCode"))
    if (lat := _source_number(geo.get("latitude"))) is not None:
        result["latitude"] = lat
    if (lon := _source_number(geo.get("longitude"))) is not None:
        result["longitude"] = lon
    if address := _address(row.get("address")):
        result["address"] = address
    if (
        distance := _source_number(object_fields(row.get("distance")).get("value"))
    ) is not None:
        result["distance"] = distance
    return result


def hotel_offer(hotel_id: str, row: Mapping[str, object]) -> HotelOffer | None:
    price = object_fields(row.get("price"))
    offer_id = text(row.get("id"))
    check_in, check_out, currency, total = (
        row.get("checkInDate"),
        row.get("checkOutDate"),
        price.get("currency"),
        price.get("total"),
    )
    if (
        not offer_id
        or not isinstance(check_in, str)
        or not isinstance(check_out, str)
        or not isinstance(currency, str)
        or not isinstance(total, str)
    ):
        return None
    amount = number(total)
    if amount is None:
        return None
    result: HotelOffer = {
        "offerId": offer_id,
        "hotelId": hotel_id,
        "checkInDate": check_in,
        "checkOutDate": check_out,
        "price": {"total": amount, "currency": currency},
    }
    room = object_fields(row.get("room"))
    if description := text(object_fields(room.get("description")).get("text")):
        result["roomDescription"] = description
    if (
        adults := _source_number(object_fields(row.get("guests")).get("adults"))
    ) is not None:
        result["adults"] = adults
    if rate := text(row.get("rateCode")):
        result["rateCode"] = rate
    cancellations = object_fields(row.get("policies")).get("cancellations")
    if isinstance(cancellations, list):
        nights = [
            number(object_fields(entry).get("numberOfNights")) or 0
            for entry in cancellations
        ]
        if any(night > 0 for night in nights):
            result["refundable"] = False
        elif all(night == 0 for night in nights):
            result["refundable"] = True
    return result


def _offers_criteria(criteria: HotelOffersCriteria) -> dict[str, str]:
    start, end = criteria["checkInDate"], criteria["checkOutDate"]
    if not _DATE.fullmatch(start) or not _DATE.fullmatch(end):
        raise AmadeusError(
            "UPSTREAM_ERROR",
            "checkInDate and checkOutDate must be ISO YYYY-MM-DD strings.",
        )
    return {
        "checkInDate": start,
        "checkOutDate": end,
        "adults": str(criteria.get("adults", 1)),
    }


def _hotel_hits(raw: Mapping[str, object], fallback: str = "") -> list[HotelOffer]:
    offers: list[HotelOffer] = []
    for hit in object_list(raw.get("data")):
        identifier = text(object_fields(hit.get("hotel")).get("hotelId"), fallback)
        if identifier:
            offers.extend(
                offer
                for row in object_list(hit.get("offers"))
                if (offer := hotel_offer(identifier, row)) is not None
            )
    return offers


class AmadeusHotels(AmadeusHttp):
    default_timeout_ms = 10_000

    async def search_hotels(
        self, criteria: HotelSearchCriteria
    ) -> list[HotelSearchResult]:
        offer_params = _offers_criteria(criteria)
        if location := criteria.get("location"):
            path = "/v1/reference-data/locations/hotels/by-geocode"
            params = {
                "latitude": str(location["lat"]),
                "longitude": str(location["lon"]),
            }
            if "radius" in location:
                params["radius"] = str(location["radius"])
        elif city := criteria.get("cityCode"):
            path = "/v1/reference-data/locations/hotels/by-city"
            params = {"cityCode": city}
        else:
            raise AmadeusError(
                "UPSTREAM_ERROR", "search_hotels requires either cityCode or location."
            )
        if ratings := criteria.get("ratings"):
            params["ratings"] = ",".join(map(str, ratings))
        token = await self._access_token()
        locations = await self._request(path, params=params, token=token)
        result = [
            hotel
            for row in object_list(locations.get("data"))
            if (hotel := _location(row)) is not None
        ]
        by_id = {hotel["hotelId"]: hotel for hotel in result}
        for batch in batched((hotel["hotelId"] for hotel in result), 20):
            query = {
                **offer_params,
                "hotelIds": ",".join(batch),
                "roomQuantity": str(criteria.get("rooms", 1)),
            }
            try:
                raw = await self._request(_OFFERS, params=query, token=token)
            except AmadeusError:
                # Availability may fail for one batch while the location results are still useful.
                continue
            cheapest: dict[str, HotelOffer] = {}
            for offer in _hotel_hits(raw):
                identifier = offer["hotelId"]
                current = cheapest.get(identifier)
                if (
                    current is None
                    or offer["price"]["total"] < current["price"]["total"]
                ):
                    cheapest[identifier] = offer
            for identifier, offer in cheapest.items():
                if identifier in by_id:
                    by_id[identifier]["fromPrice"] = offer["price"]
        return result

    async def get_hotel_offers(
        self, hotel_id: str, criteria: HotelOffersCriteria
    ) -> list[HotelOffer]:
        raw = await self._request(
            _OFFERS, params={**_offers_criteria(criteria), "hotelIds": hotel_id}
        )
        return _hotel_hits(raw, hotel_id)

    async def book_hotel(self, offer_id: str, guest: HotelGuestInfo) -> HotelBooking:
        raise AmadeusError(
            "BOOKING_NOT_SUPPORTED",
            "Amadeus hotels uses the provider-hosted checkout flow.",
        )
