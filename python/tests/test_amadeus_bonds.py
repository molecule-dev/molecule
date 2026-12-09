"""Flight pricing, hotel offers, and trip planning against a local Amadeus API."""

import asyncio
import json
import secrets
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.amadeus_http import AmadeusError
from molecule_api.bonds.flights_amadeus import AmadeusFlights
from molecule_api.bonds.hotels_amadeus import AmadeusHotels
from molecule_api.bonds.travel_amadeus import AmadeusTravel
from molecule_api.flights import Flights
from molecule_api.hotels import Hotels
from molecule_api.travel import Travel

_OPTIONS = {
    "origin": "JFK",
    "destination": "TLL",
    "departureDate": "2027-02-03",
    "returnDate": "2027-02-08",
}
_STAY = {"checkInDate": "2027-02-03", "checkOutDate": "2027-02-08"}


def _flight(identifier):
    return {
        "id": identifier,
        "type": "flight-offer",
        "price": {"total": "300.00", "grandTotal": "330.00", "currency": "EUR"},
        "itineraries": [
            {
                "duration": "PT1H35M",
                "segments": [
                    {
                        "departure": {
                            "iataCode": "JFK",
                            "at": "2027-02-03T08:00:00",
                            "terminal": "4",
                        },
                        "arrival": {"iataCode": "TLL", "at": "2027-02-03T09:35:00"},
                        "carrierCode": "XX",
                        "number": "42",
                        "aircraft": {"code": "321"},
                        "duration": "PT1H35M",
                    }
                ],
            },
            {"duration": "PT45M", "segments": []},
        ],
        "travelerPricings": [
            {
                "travelerId": "1",
                "travelerType": "ADULT",
                "price": {"total": "275.00"},
                "fareDetailsBySegment": [{"cabin": "BUSINESS"}, {"cabin": "BUSINESS"}],
            },
            {
                "travelerId": "2",
                "travelerType": "CHILD",
                "price": {"total": "55.00"},
                "fareDetailsBySegment": [{"cabin": "ECONOMY"}, {"cabin": "FIRST"}],
            },
        ],
    }


@pytest.fixture
def amadeus_stub():
    client_secret = secrets.token_urlsafe(18)
    token = secrets.token_urlsafe(18)
    records = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _dispatch(self):
            parsed = urlsplit(self.path)
            path, params = parsed.path, parse_qs(parsed.query)
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if path == "/v1/security/oauth2/token":
                records.append((path, {}, self.headers.get("Content-Type"), None))
                return (
                    (200, {"access_token": token, "expires_in": 300})
                    if parse_qs(data.decode())
                    == {
                        "grant_type": ["client_credentials"],
                        "client_id": ["fixture-client"],
                        "client_secret": [client_secret],
                    }
                    else (401, {"errors": [{"detail": client_secret}]})
                )
            if self.headers.get("Authorization") != "Bearer " + token:
                return 401, {"errors": [{"detail": token}]}
            body = json.loads(data) if data else None
            records.append((path, params, self.headers.get("Content-Type"), body))
            if path == "/v2/shopping/flight-offers":
                origin = params.get("originLocationCode", [""])[0]
                if origin == "RATE":
                    return 429, {"errors": [{"detail": token}]}
                return 200, {"data": [_flight(f"offer-{origin}")]}
            if path == "/v1/shopping/flight-offers/pricing":
                offer = body["data"]["flightOffers"][0]
                repriced = {
                    **offer,
                    "price": {**offer["price"], "grandTotal": "319.95"},
                }
                return 200, {
                    "data": {
                        "type": "flight-offers-pricing",
                        "flightOffers": [repriced],
                    }
                }
            if path.startswith("/v1/reference-data/locations/hotels/by-"):
                return 200, {
                    "data": [
                        {
                            "hotelId": f"H{i:02}",
                            "name": f"Hotel {i}",
                            "iataCode": "TLL",
                            "rating": "4",
                            "geoCode": {"latitude": 59.44, "longitude": 24.75},
                            "address": {
                                "lines": ["1 Test", "District"],
                                "countryCode": "EE",
                            },
                            "distance": {"value": 1.2},
                        }
                        for i in range(21)
                    ]
                }
            if path == "/v3/shopping/hotel-offers":
                ids = params["hotelIds"][0].split(",")
                if ids == ["H20"]:
                    return 503, {"errors": [{"detail": token}]}
                return 200, {
                    "data": [
                        {
                            "hotel": {
                                "hotelId": hotel,
                                "name": f"Stay {hotel}",
                                "rating": "4.5",
                            },
                            "offers": [
                                {
                                    "id": f"{hotel}-1",
                                    **_STAY,
                                    "room": {"description": {"text": "Sea view"}},
                                    "guests": {"adults": 2},
                                    "price": {"total": "500.55", "currency": "EUR"},
                                    "rateCode": "R1",
                                    "policies": {
                                        "cancellations": [{"numberOfNights": 1}]
                                    },
                                },
                                {
                                    "id": f"{hotel}-2",
                                    **_STAY,
                                    "price": {"total": "420.05", "currency": "EUR"},
                                    "policies": {"cancellations": []},
                                },
                                {
                                    "id": f"{hotel}-invalid",
                                    **_STAY,
                                    "price": {"total": "invalid", "currency": "EUR"},
                                },
                            ],
                        }
                        for hotel in ids
                    ]
                }
            if path == "/v1/reference-data/locations/cities":
                return 200, {
                    "data": [
                        {
                            "iataCode": "TLL",
                            "geoCode": {"latitude": 59.44, "longitude": 24.75},
                        }
                    ]
                    if params["keyword"] != ["NO-CITY"]
                    else []
                }
            if path == "/v1/shopping/activities":
                return 200, {
                    "data": [
                        {
                            "id": "activity-1",
                            "name": "Tallinn walk",
                            "shortDescription": "Old town",
                            "geoCode": {"latitude": 59.44, "longitude": 24.75},
                            "pictures": ["https://example.org/walk.jpg"],
                            "bookingLink": "https://example.org/book",
                            "minimumDuration": "PT2H",
                            "price": {"amount": "29.95", "currencyCode": "EUR"},
                        },
                        {
                            "id": "activity-2",
                            "name": "Harbor",
                            "price": {"amount": "5.30", "currencyCode": "EUR"},
                        },
                    ]
                }
            return 400, {"errors": [{"detail": token}]}

        def _handle(self):
            status, data = self._dispatch()
            body = json.dumps(data).encode()
            self.send_response(status)
            if status == 429:
                self.send_header("Retry-After", "7.9")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = _handle

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield (
                {
                    "base_url": f"http://127.0.0.1:{server.server_port}",
                    "client_id": "fixture-client",
                    "client_secret": client_secret,
                },
                records,
                token,
            )
        finally:
            server.shutdown()
            thread.join()


async def test_amadeus_flights_normalizes_and_reprices_cached_offers(amadeus_stub):
    config, requests, token = amadeus_stub
    provider = AmadeusFlights(**config, offer_cache_size=1)
    flights = Flights(BondRegistry())
    flights.set_provider(provider)
    try:
        options = {
            **_OPTIONS,
            "adults": 2,
            "children": 1,
            "infants": 1,
            "cabin": "premium-economy",
            "maxResults": 4,
        }
        first, second = await asyncio.gather(
            *(flights.search_flights(options) for _ in range(2))
        )
        assert (
            first == second
            and first[0]["price"] == 330
            and first[0]["duration"] == "PT2H20M"
        )
        segment = first[0]["segments"][0]
        assert (
            segment["aircraft"] == "321"
            and segment["departure"]["terminal"] == "4"
            and segment["arrival"]["terminal"] is None
        )
        assert sum(entry[0] == "/v1/security/oauth2/token" for entry in requests) == 1
        query = next(
            entry[1] for entry in requests if entry[0] == "/v2/shopping/flight-offers"
        )
        assert query == {
            "originLocationCode": ["JFK"],
            "destinationLocationCode": ["TLL"],
            "departureDate": ["2027-02-03"],
            "returnDate": ["2027-02-08"],
            "adults": ["2"],
            "children": ["1"],
            "infants": ["1"],
            "travelClass": ["PREMIUM_ECONOMY"],
            "nonStop": ["false"],
            "max": ["4"],
        }
        detail = await flights.get_offer("offer-JFK")
        assert detail["price"] == 319.95
        assert [
            (row["travelerType"], row["cabin"]) for row in detail["travelerPricings"]
        ] == [("adult", "business"), ("child", None)]
        priced = await flights.price_offer("offer-JFK")
        assert (
            priced["pricedAt"].tzinfo is UTC
            and abs((priced["pricedAt"] - datetime.now(UTC)).total_seconds()) < 5
        )
        assert requests[-1][2] == "application/vnd.amadeus+json" and requests[-1][
            3
        ] == {
            "data": {
                "type": "flight-offers-pricing",
                "flightOffers": [_flight("offer-JFK")],
            }
        }
        await flights.search_flights({**_OPTIONS, "origin": "BOS"})
        with pytest.raises(AmadeusError) as expired:
            await flights.price_offer("offer-JFK")
        assert expired.value.code == "UNKNOWN_OFFER"
        with pytest.raises(AmadeusError) as limited:
            await flights.search_flights({**_OPTIONS, "origin": "RATE"})
        assert (
            limited.value.code == "RATE_LIMITED"
            and limited.value.status == 429
            and limited.value.retry_after_seconds == 7
        )
        assert token not in str(limited.value)
    finally:
        await provider.close()


async def test_amadeus_hotels_batches_and_preserves_discovery_on_failure(amadeus_stub):
    config, requests, _ = amadeus_stub
    provider = AmadeusHotels(**config)
    hotels = Hotels(BondRegistry())
    hotels.set_provider(provider)
    try:
        results = await hotels.search_hotels(
            {**_STAY, "cityCode": "TLL", "ratings": [3, 4], "adults": 2, "rooms": 3}
        )
        assert len(results) == 21 and results[0]["fromPrice"] == {
            "total": 420.05,
            "currency": "EUR",
        }
        assert (
            results[0]["address"] == {"countryCode": "EE", "line": "1 Test, District"}
            and results[0]["distance"] == 1.2
        )
        assert "fromPrice" not in results[-1]
        assert [
            len(record[1]["hotelIds"][0].split(","))
            for record in requests
            if record[0] == "/v3/shopping/hotel-offers"
        ] == [20, 1]
        assert requests[1][1] == {"cityCode": ["TLL"], "ratings": ["3,4"]}
        assert requests[2][1]["roomQuantity"] == ["3"]
        offers = await hotels.get_hotel_offers("H00", {**_STAY, "adults": 2})
        assert (
            len(offers) == 2
            and offers[0]["adults"] == 2
            and offers[0]["roomDescription"] == "Sea view"
        )
        assert [row["refundable"] for row in offers] == [False, True]
        await hotels.search_hotels(
            {**_STAY, "location": {"lat": 59.44, "lon": 24.75, "radius": 5}}
        )
        assert any(
            path.endswith("/by-geocode")
            and query
            == {"latitude": ["59.44"], "longitude": ["24.75"], "radius": ["5"]}
            for path, query, _, _ in requests
        )
        with pytest.raises(AmadeusError) as blocked:
            await hotels.book_hotel(
                "H00-1",
                {
                    "firstName": "Test",
                    "lastName": "Guest",
                    "email": "guest@example.org",
                },
            )
        assert blocked.value.code == "BOOKING_NOT_SUPPORTED"
    finally:
        await provider.close()


async def test_amadeus_trip_composes_categories_and_filters(amadeus_stub, monkeypatch):
    config, requests, _ = amadeus_stub
    monkeypatch.setenv("AMADEUS_BASE_URL", config["base_url"])
    monkeypatch.setenv("AMADEUS_CLIENT_ID", config["client_id"])
    monkeypatch.setenv("AMADEUS_CLIENT_SECRET", config["client_secret"])
    provider = AmadeusTravel.from_environment()
    travel = Travel(BondRegistry())
    travel.set_provider(provider)
    try:
        result = await travel.search_trip_options(
            {
                **_OPTIONS,
                "includeActivities": True,
                "includeCars": True,
                "maxResultsPerCategory": 1,
                "travelers": {"adults": 2},
            }
        )
        assert result["cars"] == [] and result["flights"][0]["price"] == {
            "total": 330,
            "currency": "EUR",
        }
        assert "aircraft" not in result["flights"][0]["segments"][0]
        assert len(result["hotels"]) == 1 and result["hotels"][0]["rating"] == 4.5
        assert result["activities"][0] == {
            "id": "activity-1",
            "name": "Tallinn walk",
            "price": {"total": 29.95, "currency": "EUR"},
            "description": "Old town",
            "location": {"lat": 59.44, "lon": 24.75},
            "pictureUrl": "https://example.org/walk.jpg",
            "bookingUrl": "https://example.org/book",
            "minimumDuration": "PT2H",
        }
        assert (
            sum(path == "/v1/security/oauth2/token" for path, _, _, _ in requests) == 1
        )
        flights_query = next(
            query
            for path, query, _, _ in requests
            if path == "/v2/shopping/flight-offers"
        )
        assert "travelClass" not in flights_query and flights_query["adults"] == ["2"]
        point = {"lat": 59.44, "lon": 24.75}
        assert len(await travel.search_activities({"destination": point})) == 2
        assert await travel.search_activities({"destination": "NO-CITY"}) == []
        before = len(requests)
        empty = await travel.search_trip_options(
            {
                "origin": "JFK",
                "destination": "TLL",
                "departureDate": "2027-02-03",
                "includeFlights": False,
            }
        )
        assert empty == {"flights": [], "hotels": [], "activities": [], "cars": []}
        assert (
            await travel.search_cars(
                {
                    "pickupLocation": "TLL",
                    "pickupDate": "2027-02-03",
                    "returnDate": "2027-02-08",
                }
            )
            == []
        )
        assert len(requests) == before
    finally:
        await provider.close()
