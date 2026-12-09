"""Coordinate, address-component, and distance helpers for geocoding providers."""

from collections.abc import Mapping
from math import atan2, cos, isfinite, radians, sin, sqrt
from typing import cast

from molecule_api.geolocation import AddressComponents, DistanceUnit, LatLng


def haversine_distance(
    origin: LatLng, destination: LatLng, unit: DistanceUnit = "km"
) -> float:
    lat1, lat2 = radians(origin["lat"]), radians(destination["lat"])
    delta_lng = radians(destination["lng"] - origin["lng"])
    a = sin((lat2 - lat1) / 2) ** 2 + cos(lat1) * cos(lat2) * sin(delta_lng / 2) ** 2
    a = min(1.0, max(0.0, a))
    km = 6371 * 2 * atan2(sqrt(a), sqrt(1 - a))
    return km * 0.621371 if unit == "mi" else km


def number(value: object) -> float | None:
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (ValueError, OverflowError):
        return None
    return parsed if isfinite(parsed) else None


def coordinates(lat: object, lng: object) -> LatLng | None:
    latitude, longitude = number(lat), number(lng)
    if latitude is None or longitude is None:
        return None
    if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
        return None
    return {"lat": latitude, "lng": longitude}


def text(value: object) -> str | None:
    if isinstance(value, str) and value:
        return value
    if isinstance(value, list):
        return next((item for item in value if isinstance(item, str) and item), None)
    return None


def first_string(*values: object) -> str | None:
    """Choose the first string, including an explicitly empty vendor value."""
    return next((value for value in values if isinstance(value, str)), None)


def components(values: Mapping[str, str | None]) -> AddressComponents:
    return cast(
        AddressComponents,
        {key: value for key, value in values.items() if value is not None},
    )


def join_address(*parts: str | None) -> str:
    return ", ".join(part for part in parts if part)
