"""Open-Meteo current, daily, and hourly metric weather."""

import os
from datetime import UTC, datetime, timedelta, timezone, tzinfo
from math import ceil
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.weather_data import (
    coordinates,
    summarize_wmo_code,
    weather_number,
    wind_reading,
)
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


def _timezone(payload: dict, requested: str) -> tzinfo:
    name = payload.get("timezone") or requested
    if isinstance(name, str) and name != "auto":
        try:
            return ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError):
            pass
    offset = payload.get("utc_offset_seconds")
    return (
        timezone(timedelta(seconds=offset))
        if isinstance(offset, int) and abs(offset) < 86400
        else UTC
    )


def _timestamp(value: object, zone: tzinfo) -> datetime:
    if not isinstance(value, str):
        raise VendorError("UPSTREAM_ERROR", "Open-Meteo returned an invalid timestamp.")
    try:
        time = datetime.fromisoformat(value)
    except ValueError:
        raise VendorError(
            "UPSTREAM_ERROR", "Open-Meteo returned an invalid timestamp."
        ) from None
    return time.replace(tzinfo=zone) if time.tzinfo is None else time


def _rows(block: object, fields: tuple[str, ...], limit: int) -> list[dict]:
    if block is None:
        return []
    if not isinstance(block, dict) or not isinstance(block.get("time"), list):
        raise VendorError(
            "UPSTREAM_ERROR", "Open-Meteo returned an invalid forecast block."
        )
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
        for index, value in enumerate(block["time"][:limit])
    ]


def _reading(row: dict, zone: tzinfo) -> CurrentWeather:
    code = int(weather_number(row.get("weather_code")))
    return {
        "time": _timestamp(row.get("time"), zone),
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


def _day(row: dict, zone: tzinfo) -> DailyForecast:
    code = int(weather_number(row.get("weather_code")))
    return {
        "date": _timestamp(row.get("time"), zone),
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
            base_url=os.getenv("OPEN_METEO_BASE_URL", _BASE_URL),
            api_key=os.getenv("OPEN_METEO_API_KEY"),
        )

    async def _fetch(
        self, location: WeatherLocation, **parameters: str
    ) -> tuple[dict, tzinfo]:
        lat, lon = coordinates(location)
        zone = location.get("timezone", self._default_timezone)
        query = {"latitude": lat, "longitude": lon, "timezone": zone, **parameters}
        if self._api_key:
            query["apikey"] = self._api_key
        payload = await self._http.get("forecast", query)
        if not isinstance(payload, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "Open-Meteo returned an invalid weather payload."
            )
        return payload, _timezone(payload, zone)

    async def get_current(self, location: WeatherLocation) -> CurrentWeather:
        payload, zone = await self._fetch(location, current=",".join(_CURRENT))
        current = payload.get("current")
        if isinstance(current, dict):
            return _reading(current, zone)
        hourly = _rows(payload.get("hourly"), _CURRENT, 1)
        if hourly:
            return _reading(hourly[0], zone)
        raise VendorError(
            "UPSTREAM_ERROR", "Open-Meteo returned no current or hourly weather."
        )

    async def get_forecast(
        self, location: WeatherLocation, days: int = 7
    ) -> list[DailyForecast]:
        count = min(max(days, 0), 16)
        if not count:
            return []
        payload, zone = await self._fetch(
            location, daily=",".join(_DAILY), forecast_days=str(count)
        )
        return [_day(row, zone) for row in _rows(payload.get("daily"), _DAILY, count)]

    async def get_hourly(
        self, location: WeatherLocation, hours: int = 24
    ) -> list[HourlyForecast]:
        count = min(max(hours, 0), 16 * 24)
        if not count:
            return []
        payload, zone = await self._fetch(
            location, hourly=",".join(_CURRENT), forecast_days=str(ceil(count / 24))
        )
        return [
            _reading(row, zone) for row in _rows(payload.get("hourly"), _CURRENT, count)
        ]
