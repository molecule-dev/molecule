"""Provider-independent metric weather observations and forecasts."""

from datetime import datetime
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "weather"


class WeatherLocation(TypedDict):
    lat: float
    lon: float
    timezone: NotRequired[str]


class WindReading(TypedDict):
    speedKmh: float
    directionDeg: float | None
    gustKmh: NotRequired[float]


class CurrentWeather(TypedDict):
    time: datetime
    temperatureC: float
    feelsLikeC: float
    humidity: float
    precipitationMm: float
    wind: WindReading
    code: int
    summary: str


HourlyForecast = CurrentWeather


class DailyForecast(TypedDict):
    date: datetime
    temperatureMinC: float
    temperatureMaxC: float
    feelsLikeMinC: float
    feelsLikeMaxC: float
    humidity: float
    precipitationMm: float
    wind: WindReading
    code: int
    summary: str


@runtime_checkable
class WeatherProvider(Protocol):
    async def get_current(self, location: WeatherLocation) -> CurrentWeather: ...
    async def get_forecast(
        self, location: WeatherLocation, days: int = 7
    ) -> list[DailyForecast]: ...
    async def get_hourly(
        self, location: WeatherLocation, hours: int = 24
    ) -> list[HourlyForecast]: ...


class Weather:
    """Fetch weather through the application's active bond."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: WeatherProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> WeatherProvider:
        return self.bonds.require(BOND_TYPE, as_type=WeatherProvider)

    async def get_current(self, location: WeatherLocation) -> CurrentWeather:
        return await self.get_provider().get_current(location)

    async def get_forecast(
        self, location: WeatherLocation, days: int = 7
    ) -> list[DailyForecast]:
        return await self.get_provider().get_forecast(location, days)

    async def get_hourly(
        self, location: WeatherLocation, hours: int = 24
    ) -> list[HourlyForecast]:
        return await self.get_provider().get_hourly(location, hours)
