"""Amadeus flight search, bounded offer caching, and re-pricing."""

import re
from collections import OrderedDict
from collections.abc import Mapping
from datetime import UTC, datetime

from molecule_api.bonds.amadeus_http import (
    AmadeusError,
    AmadeusHttp,
    number,
    object_fields,
    object_list,
    text,
)
from molecule_api.flights import (
    CabinClass,
    FlightOffer,
    FlightOfferDetail,
    PricingResult,
    SearchFlightsOptions,
    Segment,
    SegmentEndpoint,
    TravelerPricing,
    TravelerType,
)

_CABINS: dict[CabinClass, str] = {
    "economy": "ECONOMY",
    "premium-economy": "PREMIUM_ECONOMY",
    "business": "BUSINESS",
    "first": "FIRST",
}
_FROM_CABIN = {wire: cabin for cabin, wire in _CABINS.items()}
_TRAVELERS: dict[str, TravelerType] = {
    "ADULT": "adult",
    "CHILD": "child",
    "HELD_INFANT": "held-infant",
    "SEATED_INFANT": "seated-infant",
}
_DURATION = re.compile(r"PT(?:(\d+)H)?(?:(\d+)M)?")


def _segment(data: Mapping[str, object]) -> Segment:
    def endpoint(value: object) -> SegmentEndpoint:
        raw = object_fields(value)
        return {
            "airport": text(raw.get("iataCode")),
            "at": text(raw.get("at")),
            "terminal": text(raw.get("terminal")) or None,
        }

    return {
        "departure": endpoint(data.get("departure")),
        "arrival": endpoint(data.get("arrival")),
        "carrier": text(data.get("carrierCode")),
        "flightNumber": text(data.get("number")),
        "aircraft": text(object_fields(data.get("aircraft")).get("code")) or None,
        "duration": text(data.get("duration")) or None,
    }


def _duration(itineraries: list[Mapping[str, object]]) -> str:
    minutes = 0
    for item in itineraries:
        if match := _DURATION.fullmatch(text(item.get("duration"))):
            minutes += int(match[1] or 0) * 60 + int(match[2] or 0)
    hours, remaining = divmod(minutes, 60)
    return (
        "PT"
        + (f"{hours}H" if hours else "")
        + (f"{remaining}M" if remaining or not hours else "")
    )


def _price(raw: Mapping[str, object]) -> tuple[float, str]:
    price = object_fields(raw.get("price"))
    grand = price.get("grandTotal")
    total = number(grand if grand is not None else price.get("total"))
    if total is None:
        raise AmadeusError(
            "UPSTREAM_ERROR",
            "Amadeus flight offer did not include a numeric price.",
            502,
        )
    return total, text(price.get("currency"))


def flight_offer(raw: Mapping[str, object]) -> FlightOffer:
    itineraries = object_list(raw.get("itineraries"))
    amount, currency = _price(raw)
    return {
        "id": text(raw.get("id")),
        "price": amount,
        "currency": currency,
        "segments": [
            _segment(segment)
            for itinerary in itineraries
            for segment in object_list(itinerary.get("segments"))
        ],
        "duration": _duration(itineraries),
    }


def _travelers(raw: Mapping[str, object]) -> list[TravelerPricing] | None:
    pricing = raw.get("travelerPricings")
    if not isinstance(pricing, list):
        return None
    result: list[TravelerPricing] = []
    for row in object_list(pricing):
        cabins = {
            text(detail.get("cabin"))
            for detail in object_list(row.get("fareDetailsBySegment"))
        }
        cabin = _FROM_CABIN.get(next(iter(cabins))) if len(cabins) == 1 else None
        result.append(
            {
                "travelerId": text(row.get("travelerId")),
                "travelerType": _TRAVELERS.get(text(row.get("travelerType")), "adult"),
                "price": number(object_fields(row.get("price")).get("total")) or 0,
                "cabin": cabin,
            }
        )
    return result


class AmadeusFlights(AmadeusHttp):
    token_failure_code = "UPSTREAM_ERROR"
    rate_limit_code = "RATE_LIMITED"

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        base_url: str | None = None,
        use_production: bool | None = None,
        timeout_ms: float | None = None,
        offer_cache_size: int = 1000,
    ) -> None:
        super().__init__(
            client_id=client_id,
            client_secret=client_secret,
            base_url=base_url,
            use_production=use_production,
            timeout_ms=timeout_ms,
        )
        self._capacity = max(0, offer_cache_size)
        self._offers: OrderedDict[str, Mapping[str, object]] = OrderedDict()

    async def search_flights(self, options: SearchFlightsOptions) -> list[FlightOffer]:
        params = {
            "originLocationCode": options["origin"],
            "destinationLocationCode": options["destination"],
            "departureDate": options["departureDate"],
            "adults": str(options.get("adults", 1)),
            "travelClass": _CABINS[options.get("cabin", "economy")],
            "nonStop": "false",
        }
        if return_date := options.get("returnDate"):
            params["returnDate"] = return_date
        for name, value in (
            ("children", options.get("children", 0)),
            ("infants", options.get("infants", 0)),
            ("max", options.get("maxResults", 0)),
        ):
            if value > 0:
                params[name] = str(value)
        raw = await self._request("/v2/shopping/flight-offers", params=params)
        offers = object_list(raw.get("data"))
        mapped = [flight_offer(offer) for offer in offers]
        for offer in offers:
            if key := text(offer.get("id")):
                self._offers[key] = offer
                self._offers.move_to_end(key)
                if len(self._offers) > self._capacity:
                    self._offers.popitem(last=False)
        return mapped

    async def _reprice(self, offer_id: str) -> Mapping[str, object]:
        source = self._offers.get(offer_id)
        if source is None:
            raise AmadeusError(
                "UNKNOWN_OFFER",
                "Amadeus flight offer is out of cache. Search again before requesting pricing.",
            )
        data = await self._request(
            "/v1/shopping/flight-offers/pricing",
            body={"data": {"type": "flight-offers-pricing", "flightOffers": [source]}},
        )
        offers = object_list(object_fields(data.get("data")).get("flightOffers"))
        if not offers:
            raise AmadeusError(
                "UPSTREAM_ERROR", "Amadeus returned no repriced flight offer.", 502
            )
        return offers[0]

    async def get_offer(self, offer_id: str) -> FlightOfferDetail:
        priced = await self._reprice(offer_id)
        return {**flight_offer(priced), "travelerPricings": _travelers(priced)}

    async def price_offer(self, offer_id: str) -> PricingResult:
        priced = await self._reprice(offer_id)
        amount, currency = _price(priced)
        return {
            "offerId": offer_id,
            "price": amount,
            "currency": currency,
            "travelerPricings": _travelers(priced),
            "pricedAt": datetime.now(UTC),
        }
