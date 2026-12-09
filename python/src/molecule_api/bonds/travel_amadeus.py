"""Amadeus trip planning over concurrent flight, hotel, and activity searches."""

import asyncio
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
from molecule_api.bonds.flights_amadeus import flight_offer
from molecule_api.bonds.hotels_amadeus import hotel_offer
from molecule_api.hotels import GeoLocation
from molecule_api.travel import (
    ActivityOffer,
    CarOffer,
    FlightOffer,
    HotelOffer,
    SearchActivitiesOptions,
    SearchCarsOptions,
    SearchTripOptions,
    TripSearchResult,
)


def _flight(raw: Mapping[str, object]) -> FlightOffer:
    offer = flight_offer(raw)
    return {
        "id": offer["id"],
        "price": {"total": offer["price"], "currency": offer["currency"]},
        "duration": offer["duration"],
        "segments": [
            {
                "departure": segment["departure"],
                "arrival": segment["arrival"],
                "carrier": segment["carrier"],
                "flightNumber": segment["flightNumber"],
                "duration": segment.get("duration"),
            }
            for segment in offer["segments"]
        ],
    }


def _hotels(raw: Mapping[str, object]) -> list[HotelOffer]:
    offers: list[HotelOffer] = []
    for hit in object_list(raw.get("data")):
        hotel = object_fields(hit.get("hotel"))
        identifier, name = text(hotel.get("hotelId")), hotel.get("name")
        if not identifier or not isinstance(name, str):
            continue
        rating = number(hotel.get("rating"))
        for row in object_list(hit.get("offers")):
            if offer := hotel_offer(identifier, row):
                result: HotelOffer = {
                    "id": offer["offerId"],
                    "hotelId": identifier,
                    "name": name,
                    "price": offer["price"],
                    "checkInDate": offer["checkInDate"],
                    "checkOutDate": offer["checkOutDate"],
                }
                if rating is not None:
                    result["rating"] = rating
                if "roomDescription" in offer:
                    result["roomDescription"] = offer["roomDescription"]
                if "refundable" in offer:
                    result["refundable"] = offer["refundable"]
                offers.append(result)
    return offers


def _geo(value: object) -> GeoLocation | None:
    data = object_fields(value)
    lat, lon = data.get("latitude"), data.get("longitude")
    if (
        isinstance(lat, (int, float))
        and isinstance(lon, (int, float))
        and number(lat) is not None
        and number(lon) is not None
    ):
        return {"lat": lat, "lon": lon}
    return None


def _activity(row: Mapping[str, object]) -> ActivityOffer | None:
    identifier, name = text(row.get("id")), text(row.get("name"))
    price = object_fields(row.get("price"))
    amount, currency = price.get("amount"), price.get("currencyCode")
    if (
        not identifier
        or not name
        or not isinstance(amount, str)
        or not isinstance(currency, str)
    ):
        return None
    total = number(amount)
    if total is None:
        return None
    result: ActivityOffer = {
        "id": identifier,
        "name": name,
        "price": {"total": total, "currency": currency},
    }
    if description := text(row.get("shortDescription"), text(row.get("description"))):
        result["description"] = description
    if location := _geo(row.get("geoCode")):
        result["location"] = location
    pictures = row.get("pictures")
    if isinstance(pictures, list) and pictures and (url := text(pictures[0])):
        result["pictureUrl"] = url
    if link := text(row.get("bookingLink")):
        result["bookingUrl"] = link
    if duration := text(row.get("minimumDuration")):
        result["minimumDuration"] = duration
    return result


class AmadeusTravel(AmadeusHttp):
    async def _search_flights(
        self, options: SearchTripOptions, token: str
    ) -> list[FlightOffer]:
        if not options.get("includeFlights", True):
            return []
        travelers = options.get("travelers", {})
        params = {
            "originLocationCode": options["origin"],
            "destinationLocationCode": options["destination"],
            "departureDate": options["departureDate"],
            "adults": str(travelers.get("adults", 1)),
        }
        if return_date := options.get("returnDate"):
            params["returnDate"] = return_date
        for key, count in (
            ("max", options.get("maxResultsPerCategory", 0)),
            ("children", travelers.get("children", 0)),
            ("infants", travelers.get("infants", 0)),
        ):
            if count > 0:
                params[key] = str(count)
        raw = await self._request(
            "/v2/shopping/flight-offers", params=params, token=token
        )
        return [_flight(row) for row in object_list(raw.get("data"))]

    async def _search_hotels(
        self, options: SearchTripOptions, token: str
    ) -> list[HotelOffer]:
        check_out = options.get("returnDate")
        if not check_out or not options.get("includeHotels", True):
            return []
        limit = options.get("maxResultsPerCategory", 0)
        limit = limit if limit > 0 else 20
        locations = await self._request(
            "/v1/reference-data/locations/hotels/by-city",
            params={"cityCode": options["destination"]},
            token=token,
        )
        ids = [
            code
            for location in object_list(locations.get("data"))
            if (code := text(location.get("hotelId")))
        ][:limit]
        offers: list[HotelOffer] = []
        for group in batched(ids, 20):
            params = {
                "hotelIds": ",".join(group),
                "checkInDate": options["departureDate"],
                "checkOutDate": check_out,
                "adults": str(options.get("travelers", {}).get("adults", 1)),
            }
            try:
                hotels = await self._request(
                    "/v3/shopping/hotel-offers", params=params, token=token
                )
            except AmadeusError:
                continue
            offers.extend(_hotels(hotels))
            if len(offers) >= limit:
                break
        return offers[:limit]

    async def _search_activities(
        self,
        destination: str | GeoLocation,
        limit: int | None,
        token: str,
    ) -> list[ActivityOffer]:
        point: GeoLocation | None
        if isinstance(destination, str):
            cities = await self._request(
                "/v1/reference-data/locations/cities",
                params={"keyword": destination, "max": "1"},
                token=token,
            )
            point = next(
                (
                    found
                    for row in object_list(cities.get("data"))
                    if (found := _geo(row.get("geoCode")))
                ),
                None,
            )
        else:
            point = destination
        if not point:
            return []
        activities = await self._request(
            "/v1/shopping/activities",
            params={"latitude": str(point["lat"]), "longitude": str(point["lon"])},
            token=token,
        )
        results = [
            offer
            for row in object_list(activities.get("data"))
            if (offer := _activity(row))
        ]
        return results[:limit] if limit is not None and limit > 0 else results

    async def _trip_activities(
        self, options: SearchTripOptions, token: str
    ) -> list[ActivityOffer]:
        if not options.get("includeActivities"):
            return []
        return await self._search_activities(
            options["destination"], options.get("maxResultsPerCategory"), token
        )

    async def search_trip_options(self, options: SearchTripOptions) -> TripSearchResult:
        token = await self._access_token()
        flights, hotels, activities = await asyncio.gather(
            self._search_flights(options, token),
            self._search_hotels(options, token),
            self._trip_activities(options, token),
        )
        return {
            "flights": flights,
            "hotels": hotels,
            "cars": [],
            "activities": activities,
        }

    async def search_activities(
        self, options: SearchActivitiesOptions
    ) -> list[ActivityOffer]:
        return await self._search_activities(
            options["destination"],
            options.get("maxResults"),
            await self._access_token(),
        )

    async def search_cars(self, options: SearchCarsOptions) -> list[CarOffer]:
        # The upstream Self-Service provider offers no supported rental search endpoint.
        return []
