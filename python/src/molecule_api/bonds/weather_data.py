"""Shared normalization helpers for metric weather bonds."""

from math import isfinite

from molecule_api.bonds.json_http import VendorError
from molecule_api.js_values import js_string
from molecule_api.weather import WeatherLocation, WindReading

_WMO_SUMMARIES = {
    0: "Clear sky",
    1: "Mainly clear",
    2: "Partly cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Fog",
    51: "Light drizzle",
    53: "Moderate drizzle",
    55: "Dense drizzle",
    56: "Freezing drizzle",
    57: "Freezing drizzle",
    61: "Light rain",
    63: "Moderate rain",
    65: "Heavy rain",
    66: "Freezing rain",
    67: "Freezing rain",
    71: "Light snow",
    73: "Moderate snow",
    75: "Heavy snow",
    77: "Snow grains",
    80: "Light rain showers",
    81: "Moderate rain showers",
    82: "Violent rain showers",
    85: "Light snow showers",
    86: "Heavy snow showers",
    95: "Thunderstorm",
    96: "Thunderstorm with hail",
    99: "Thunderstorm with hail",
}


def summarize_wmo_code(code: int) -> str:
    return _WMO_SUMMARIES.get(code, "Unknown")


def coordinates(location: WeatherLocation) -> tuple[str, str]:
    lat, lon = location["lat"], location["lon"]
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError(
            "Weather latitude and longitude must be within geographic bounds."
        )
    return js_string(lat), js_string(lon)


def weather_number(value: object, default: float | None = None) -> float:
    if value is None and default is not None:
        return default
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and isfinite(value)
    ):
        return float(value)
    raise VendorError(
        "UPSTREAM_ERROR", "Weather provider returned a missing or invalid metric."
    )


def wind_reading(
    speed: object,
    direction: object = None,
    gust: object = None,
    *,
    factor: float = 1,
) -> WindReading:
    normalized: WindReading = {
        "speedKmh": weather_number(speed) * factor,
        "directionDeg": weather_number(direction) if direction is not None else None,
    }
    if gust is not None:
        normalized["gustKmh"] = weather_number(gust) * factor
    return normalized
