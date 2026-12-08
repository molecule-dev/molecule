"""OpenWeather One Call v3 observations and metric forecasts."""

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
from molecule_api.secrets import SecretDefinition
from molecule_api.weather import (
    CurrentWeather,
    DailyForecast,
    HourlyForecast,
    WeatherLocation,
    WindReading,
)

_BASE_URL = "https://api.openweathermap.org/data/3.0"
_CODES = {
    300: 51,
    310: 51,
    313: 51,
    302: 55,
    312: 55,
    314: 55,
    500: 61,
    502: 65,
    503: 65,
    504: 65,
    511: 66,
    520: 80,
    521: 81,
    522: 82,
    531: 82,
    600: 71,
    602: 75,
    611: 67,
    612: 67,
    613: 67,
    615: 67,
    616: 67,
    620: 85,
    621: 86,
    622: 86,
    801: 1,
    802: 2,
    803: 3,
    804: 3,
}
_GROUP_CODES = {2: 95, 3: 53, 5: 63, 6: 73, 7: 45}


def owm_code_to_wmo_code(code: int) -> int:
    """Map condition groups and exceptions to the shared WMO codes."""
    return _CODES.get(code, _GROUP_CODES.get(code // 100, 0))


def _code(row: dict) -> int:
    conditions = row.get("weather")
    if isinstance(conditions, list) and conditions and isinstance(conditions[0], dict):
        return owm_code_to_wmo_code(
            int(weather_number(conditions[0].get("id"), default=800))
        )
    return 0


def _timestamp(row: dict) -> datetime:
    try:
        return datetime.fromtimestamp(weather_number(row.get("dt")), UTC)
    except (ValueError, OverflowError, OSError):
        raise VendorError(
            "UPSTREAM_ERROR", "OpenWeather returned an invalid timestamp."
        ) from None


def _wind(row: dict) -> WindReading:
    return wind_reading(
        row.get("wind_speed"), row.get("wind_deg"), row.get("wind_gust"), factor=3.6
    )


def _reading(row: dict) -> CurrentWeather:
    code = _code(row)
    precipitation = sum(
        weather_number(block.get("1h"), default=0)
        for kind in ("rain", "snow")
        if isinstance(block := row.get(kind), dict)
    )
    return {
        "time": _timestamp(row),
        "temperatureC": weather_number(row.get("temp")),
        "feelsLikeC": weather_number(row.get("feels_like")),
        "humidity": weather_number(row.get("humidity")),
        "precipitationMm": precipitation,
        "wind": _wind(row),
        "code": code,
        "summary": summarize_wmo_code(code),
    }


def _day(row: dict) -> DailyForecast:
    code = _code(row)
    temperatures = row.get("temp")
    feels = row.get("feels_like")
    if not isinstance(temperatures, dict) or not isinstance(feels, dict):
        raise VendorError(
            "UPSTREAM_ERROR", "OpenWeather returned an invalid daily forecast."
        )
    apparent = [
        weather_number(feels.get(period)) for period in ("morn", "day", "eve", "night")
    ]
    return {
        "date": _timestamp(row),
        "temperatureMinC": weather_number(temperatures.get("min")),
        "temperatureMaxC": weather_number(temperatures.get("max")),
        "feelsLikeMinC": min(apparent),
        "feelsLikeMaxC": max(apparent),
        "humidity": weather_number(row.get("humidity")),
        "precipitationMm": weather_number(row.get("rain"), default=0)
        + weather_number(row.get("snow"), default=0),
        "wind": _wind(row),
        "code": code,
        "summary": summarize_wmo_code(code),
    }


def _entries(payload: dict, key: str, max_entries: int | float) -> list[dict]:
    block = payload.get(key)
    if block is None:
        return []
    if not isinstance(block, list):
        raise VendorError(
            "UPSTREAM_ERROR", "OpenWeather returned an invalid forecast block."
        )
    limit = max(0, ceil(min(max_entries, len(block))))
    return [entry for entry in block[:limit] if isinstance(entry, dict)]


class OpenWeather:
    """Fetch One Call v3 forecasts without exposing the API key in errors."""

    secret_definitions = (
        SecretDefinition(
            "OPENWEATHER_API_KEY",
            "OpenWeather API key — Sign up at OpenWeatherMap (free tier available) and copy your API key.",
            help_url="https://home.openweathermap.org/api_keys",
        ),
    )

    def __init__(
        self,
        *,
        base_url: str = _BASE_URL,
        api_key: str | None = None,
        timeout_ms: float = 10000,
    ) -> None:
        self._http = JsonHttpClient(base_url, timeout=timeout_ms / 1000)
        self._api_key = api_key

    @classmethod
    def from_environment(cls) -> "OpenWeather":
        return cls(base_url=os.getenv("OPENWEATHER_BASE_URL") or _BASE_URL)

    async def _fetch(self, location: WeatherLocation, exclude: str) -> dict:
        key = self._api_key or os.getenv("OPENWEATHER_API_KEY")
        if not key:
            raise VendorError(
                "NOT_CONFIGURED", "Set OPENWEATHER_API_KEY to use the OpenWeather bond."
            )
        lat, lon = coordinates(location)
        result = await self._http.get(
            "onecall",
            {
                "lat": lat,
                "lon": lon,
                "appid": key,
                "units": "metric",
                "exclude": exclude,
            },
        )
        if not isinstance(result, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "OpenWeather returned an invalid weather payload."
            )
        return result

    async def get_current(self, location: WeatherLocation) -> CurrentWeather:
        payload = await self._fetch(location, "minutely,hourly,daily")
        current = payload.get("current")
        if isinstance(current, dict):
            return _reading(current)
        hourly = _entries(payload, "hourly", 1)
        if hourly:
            return _reading(hourly[0])
        raise VendorError(
            "UPSTREAM_ERROR", "OpenWeather returned no current or hourly weather."
        )

    async def get_forecast(
        self, location: WeatherLocation, days: int | float | None = None
    ) -> list[DailyForecast]:
        payload = await self._fetch(location, "current,minutely,hourly")
        return [
            _day(row) for row in _entries(payload, "daily", 7 if days is None else days)
        ]

    async def get_hourly(
        self, location: WeatherLocation, hours: int | float | None = None
    ) -> list[HourlyForecast]:
        payload = await self._fetch(location, "current,minutely,daily")
        return [
            _reading(row)
            for row in _entries(payload, "hourly", 24 if hours is None else hours)
        ]
