"""Open-Meteo current, daily, and hourly metric weather."""

import os
from datetime import UTC, datetime
from math import ceil

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.weather_data import (
    coordinates,
    summarize_wmo_code,
    weather_number,
    wind_reading,
)
from molecule_api.js_values import js_string
from molecule_api.weather import (
    CurrentWeather,
    DailyForecast,
    HourlyForecast,
    WeatherLocation,
)

_BASE_URL = "https://api.open-meteo.com/v1"
_CURRENT = (
    "temperature_2m",
    "apparent_temperature",
    "relative_humidity_2m",
    "precipitation",
    "wind_speed_10m",
    "wind_direction_10m",
    "wind_gusts_10m",
    "weather_code",
)
_DAILY = (
    "temperature_2m_min",
    "temperature_2m_max",
    "apparent_temperature_min",
    "apparent_temperature_max",
    "relative_humidity_2m_mean",
    "precipitation_sum",
    "wind_speed_10m_max",
    "wind_direction_10m_dominant",
    "wind_gusts_10m_max",
    "weather_code",
)


def _timestamp(value: object) -> datetime:
    if not isinstance(value, str):
        raise VendorError("UPSTREAM_ERROR", "Open-Meteo returned an invalid timestamp.")
    try:
        time = datetime.fromisoformat(value)
        if time.tzinfo is not None:
            return time.astimezone(UTC)
        # JavaScript Date interprets date-only ISO strings as UTC. For naive
        # date-times it uses the server process timezone, including DST.
        if len(value) == 10:
            return time.replace(tzinfo=UTC)
        return datetime.fromtimestamp(time.timestamp(), UTC)
    except (ValueError, OverflowError, OSError):
        raise VendorError(
            "UPSTREAM_ERROR", "Open-Meteo returned an invalid timestamp."
        ) from None


def _rows(block: object, fields: tuple[str, ...], limit: int | float) -> list[dict]:
    if block is None:
        return []
    if not isinstance(block, dict) or not isinstance(block.get("time"), list):
        raise VendorError(
            "UPSTREAM_ERROR", "Open-Meteo returned an invalid forecast block."
        )
    times = block["time"]
    count = max(0, ceil(min(limit, len(times))))
    columns = {name: block.get(name) for name in fields}
    return [
        {
            "time": value,
            **{
                name: column[index]
                for name, column in columns.items()
                if isinstance(column, list) and index < len(column)
            },
        }
        for index, value in enumerate(times[:count])
    ]


def _reading(row: dict) -> CurrentWeather:
    code = int(weather_number(row.get("weather_code")))
    return {
        "time": _timestamp(row.get("time")),
        "temperatureC": weather_number(row.get("temperature_2m")),
        "feelsLikeC": weather_number(row.get("apparent_temperature")),
        "humidity": weather_number(row.get("relative_humidity_2m")),
        "precipitationMm": weather_number(row.get("precipitation"), default=0),
        "wind": wind_reading(
            row.get("wind_speed_10m"),
            row.get("wind_direction_10m"),
            row.get("wind_gusts_10m"),
        ),
        "code": code,
        "summary": summarize_wmo_code(code),
    }


def _day(row: dict) -> DailyForecast:
    code = int(weather_number(row.get("weather_code")))
    return {
        "date": _timestamp(row.get("time")),
        "temperatureMinC": weather_number(row.get("temperature_2m_min")),
        "temperatureMaxC": weather_number(row.get("temperature_2m_max")),
        "feelsLikeMinC": weather_number(row.get("apparent_temperature_min")),
        "feelsLikeMaxC": weather_number(row.get("apparent_temperature_max")),
        "humidity": weather_number(row.get("relative_humidity_2m_mean")),
        "precipitationMm": weather_number(row.get("precipitation_sum"), default=0),
        "wind": wind_reading(
            row.get("wind_speed_10m_max"),
            row.get("wind_direction_10m_dominant"),
            row.get("wind_gusts_10m_max"),
        ),
        "code": code,
        "summary": summarize_wmo_code(code),
    }


class OpenMeteoWeather:
    """Fetch forecasts from public or configured Open-Meteo endpoints."""

    def __init__(
        self,
        *,
        base_url: str = _BASE_URL,
        api_key: str | None = None,
        timeout_ms: float = 10000,
        default_timezone: str = "auto",
    ) -> None:
        self._http = JsonHttpClient(base_url, timeout=timeout_ms / 1000)
        self._api_key = api_key
        self._default_timezone = default_timezone

    @classmethod
    def from_environment(cls) -> "OpenMeteoWeather":
        return cls(
            base_url=os.getenv("OPEN_METEO_BASE_URL") or _BASE_URL,
            api_key=os.getenv("OPEN_METEO_API_KEY"),
        )

    async def _fetch(
        self, location: WeatherLocation, **parameters: str
    ) -> dict:
        lat, lon = coordinates(location)
        zone = location.get("timezone")
        query = {
            "latitude": lat,
            "longitude": lon,
            "timezone": self._default_timezone if zone is None else zone,
            **parameters,
        }
        if self._api_key:
            query["apikey"] = self._api_key
        payload = await self._http.get("forecast", query)
        if not isinstance(payload, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "Open-Meteo returned an invalid weather payload."
            )
        return payload

    async def get_current(self, location: WeatherLocation) -> CurrentWeather:
        payload = await self._fetch(location, current=",".join(_CURRENT))
        current = payload.get("current")
        if isinstance(current, dict):
            return _reading(current)
        hourly = _rows(payload.get("hourly"), _CURRENT, 1)
        if hourly:
            return _reading(hourly[0])
        raise VendorError(
            "UPSTREAM_ERROR", "Open-Meteo returned no current or hourly weather."
        )

    async def get_forecast(
        self, location: WeatherLocation, days: int | float | None = None
    ) -> list[DailyForecast]:
        count = 7 if days is None else days
        payload = await self._fetch(
            location, daily=",".join(_DAILY), forecast_days=js_string(count)
        )
        return [_day(row) for row in _rows(payload.get("daily"), _DAILY, count)]

    async def get_hourly(
        self, location: WeatherLocation, hours: int | float | None = None
    ) -> list[HourlyForecast]:
        count = 24 if hours is None else hours
        payload = await self._fetch(
            location,
            hourly=",".join(_CURRENT),
            forecast_days=str(max(1, ceil(count / 24))),
        )
        return [_reading(row) for row in _rows(payload.get("hourly"), _CURRENT, count)]
