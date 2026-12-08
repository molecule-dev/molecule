"""Verify metric weather, timezone handling, forecast slicing, and safe vendor errors."""

import asyncio
import json
import os
import secrets
import shutil
import subprocess
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.open_meteo import OpenMeteoWeather
from molecule_api.bonds.open_weather import OpenWeather, owm_code_to_wmo_code
from molecule_api.bonds.weather_data import summarize_wmo_code
from molecule_api.weather import Weather

_LOCATION = {"lat": 59.437, "lon": 24.7536, "timezone": "Europe/Tallinn"}


@pytest.fixture
def weather_stub():
    credential = secrets.token_urlsafe(16)
    state = {"requests": [], "status": 200, "fallback": False}
    meteo_current = {
        "time": "2026-03-01T10:00",
        "temperature_2m": 2,
        "apparent_temperature": -2,
        "relative_humidity_2m": 70,
        "precipitation": 1.5,
        "wind_speed_10m": 14,
        "wind_direction_10m": None,
        "wind_gusts_10m": 22,
        "weather_code": 61,
    }
    meteo_hourly = {key: [value, value] for key, value in meteo_current.items()}
    meteo_hourly["time"] = ["2026-03-01T10:00", "2026-03-01T11:00"]
    meteo_daily = {
        "time": ["2026-03-01", "2026-03-02"],
        "temperature_2m_min": [0, 1],
        "temperature_2m_max": [4, 5],
        "apparent_temperature_min": [-5, -4],
        "apparent_temperature_max": [3, 5],
        "relative_humidity_2m_mean": [70, 55],
        "precipitation_sum": [1.25, 3],
        "wind_speed_10m_max": [26, 22],
        "wind_direction_10m_dominant": [90, 92],
        "wind_gusts_10m_max": [None, 26],
        "weather_code": [66, 45],
    }
    owm_current = {
        "dt": 1772352000,
        "temp": 2,
        "feels_like": -2,
        "humidity": 70,
        "wind_speed": 5,
        "wind_deg": 80,
        "wind_gust": 10,
        "weather": [{"id": 500}],
        "rain": {"1h": 1},
        "snow": {"1h": 0.5},
    }
    owm_daily = {
        "dt": 1772352000,
        "temp": {"min": 0, "max": 7},
        "feels_like": {"morn": 2, "day": 7, "eve": 1, "night": -2},
        "humidity": 65,
        "wind_speed": 5,
        "rain": 3.8,
        "weather": [{"id": 620}],
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def do_GET(self):
            target = urlsplit(self.path)
            query = parse_qs(target.query)
            key = "apikey" if target.path.endswith("forecast") else "appid"
            valid = query.pop(key, [""]) == [credential]
            state["requests"].append((target.path, query, valid))
            status = state["status"] if valid else 403
            payload = {"error": credential}
            if status == 200 and key == "apikey":
                payload = {"timezone": "Europe/Tallinn", "utc_offset_seconds": 7200}
                if "current" in query and not state["fallback"]:
                    payload["current"] = meteo_current
                if "hourly" in query or state["fallback"]:
                    payload["hourly"] = meteo_hourly
                if "daily" in query:
                    payload["daily"] = meteo_daily
            elif status == 200:
                payload = {
                    "hourly": [owm_current, {**owm_current, "dt": 1772355600}],
                    "daily": [owm_daily, {**owm_daily, "dt": 1772438400}],
                }
                if not state["fallback"]:
                    payload["current"] = owm_current
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield (f"http://127.0.0.1:{server.server_port}", credential, state)
        finally:
            server.shutdown()
            worker.join()


async def test_weather_registry_and_open_meteo_contract(weather_stub):
    endpoint, credential, state = weather_stub
    weather = Weather(BondRegistry())
    assert not weather.has_provider()
    with pytest.raises(LookupError):
        weather.get_provider()
    weather.set_provider(
        OpenMeteoWeather(base_url=f"{endpoint}/v1", api_key=credential)
    )
    assert weather.has_provider()
    current = await weather.get_current(_LOCATION)
    assert current == {
        "time": datetime(2026, 3, 1, 8, tzinfo=UTC),
        "temperatureC": 2,
        "feelsLikeC": -2,
        "humidity": 70,
        "precipitationMm": 1.5,
        "wind": {"speedKmh": 14, "directionDeg": None, "gustKmh": 22},
        "code": 61,
        "summary": "Light rain",
    }
    daily = await weather.get_forecast(_LOCATION, 1)
    assert daily[0]["date"].utcoffset() == timedelta(hours=2)
    assert daily[0]["humidity"] == 70 and daily[0]["summary"] == "Freezing rain"
    assert daily[0]["wind"] == {"speedKmh": 26, "directionDeg": 90}
    assert len(daily) == len(await weather.get_hourly(_LOCATION, 1)) == 1
    assert all(
        path == "/v1/forecast" and authenticated
        for path, _query, authenticated in state["requests"]
    )
    assert all(
        query["timezone"] == ["Europe/Tallinn"] for _, query, _ in state["requests"]
    )
    assert state["requests"][2][1]["forecast_days"] == ["1"]
    state["fallback"] = True
    assert await weather.get_current(_LOCATION) == current


async def test_open_meteo_wire_and_weather_fields_match_original_typescript(
    weather_stub,
):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/weather/open-meteo/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript weather provider are required")
    endpoint, fixture_key, server = weather_stub
    config = {
        "baseUrl": f"{endpoint}/v1",
        "apiKey": fixture_key,
        "defaultTimezone": "UTC",
    }
    location = {**_LOCATION, "timezone": "UTC"}
    range_codes = list(range(110))
    ref = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        const { createProvider, summarizeWmoCode } = await import(process.argv[1]);
        const { config, location, codes } = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider(config);
        const current = await provider.getCurrent(location);
        const hourly = await provider.getHourly(location, 2);
        const daily = await provider.getForecast(location, 1);
        console.log(JSON.stringify({ current, hourly, daily, summaries: codes.map(summarizeWmoCode) }));
        """,
            source.as_uri(),
        ],
        input=json.dumps(
            {"config": config, "location": location, "codes": range_codes}
        ),
        env={**os.environ, "TZ": "UTC"},
        capture_output=True,
        check=True,
        text=True,
        timeout=15,
    )
    expected = json.loads(ref.stdout)
    requests = list(server["requests"])
    server["requests"].clear()
    weather = OpenMeteoWeather(base_url=f"{endpoint}/v1", api_key=fixture_key)
    current = await weather.get_current(location)
    hourly = await weather.get_hourly(location, 2)
    daily = await weather.get_forecast(location, 1)
    assert server["requests"] == requests
    assert current.pop("time").isoformat()[:16] == expected["current"].pop("time")[:16]
    for left, right in zip(hourly, expected["hourly"], strict=True):
        assert left.pop("time").isoformat()[:16] == right.pop("time")[:16]
    for left, right in zip(daily, expected["daily"], strict=True):
        assert left.pop("date").isoformat()[:10] == right.pop("date")[:10]
    assert {
        "current": current,
        "hourly": hourly,
        "daily": daily,
        "summaries": [summarize_wmo_code(code) for code in range_codes],
    } == expected


async def test_openweather_units_keys_and_provider_fallback(weather_stub, monkeypatch):
    endpoint, credential, state = weather_stub
    monkeypatch.delenv("OPENWEATHER_API_KEY", raising=False)
    with pytest.raises(VendorError, match="OPENWEATHER_API_KEY"):
        await OpenWeather(base_url=endpoint).get_current(_LOCATION)
    monkeypatch.setenv("OPENWEATHER_API_KEY", credential)
    weather = Weather(BondRegistry())
    weather.set_provider(OpenWeather(base_url=f"{endpoint}/data/3.0"))
    current = await weather.get_current(_LOCATION)
    assert current["code"] == 61 and current["precipitationMm"] == 1.5
    assert current["wind"] == {"speedKmh": 18, "directionDeg": 80, "gustKmh": 36}
    assert current["time"].tzinfo == UTC
    daily = await weather.get_forecast(_LOCATION, 1)
    assert daily[0]["feelsLikeMinC"] == -2 and daily[0]["feelsLikeMaxC"] == 7
    assert daily[0]["summary"] == "Light snow showers"
    assert daily[0]["wind"] == {"speedKmh": 18, "directionDeg": None}
    assert len(daily) == len(await weather.get_hourly(_LOCATION, 1)) == 1
    assert all(
        path == "/data/3.0/onecall" and authenticated
        for path, _query, authenticated in state["requests"]
    )
    assert all(query["units"] == ["metric"] for _, query, _ in state["requests"])
    assert state["requests"][0][1]["exclude"] == ["minutely,hourly,daily"]
    assert [
        owm_code_to_wmo_code(code) for code in (211, 300, 503, 511, 616, 781, 804, 999)
    ] == [95, 51, 65, 66, 67, 45, 3, 0]
    state["fallback"] = True
    assert await weather.get_current(_LOCATION) == current
    state["status"] = 429
    with pytest.raises(VendorError) as failed:
        await weather.get_current(_LOCATION)
    assert failed.value.code == "RATE_LIMITED"
    assert credential not in str(failed.value)


@pytest.mark.skipif(
    not (
        os.getenv("MOLECULE_TEST_OPEN_METEO_LIVE") == "1"
        or os.getenv("OPEN_METEO_API_KEY")
    ),
    reason="Enable the public Open-Meteo check with MOLECULE_TEST_OPEN_METEO_LIVE",
)
async def test_open_meteo_live():
    weather = OpenMeteoWeather.from_environment()
    assert 0 <= (await weather.get_current(_LOCATION))["humidity"] <= 100
    days = await weather.get_forecast(_LOCATION, 2)
    assert len(days) == 2 and days[0]["date"] < days[1]["date"]
    hourly = await weather.get_hourly(_LOCATION, 3)
    assert len(hourly) == 3 and hourly[0]["time"] < hourly[1]["time"]


@pytest.mark.skipif(
    not os.getenv("OPENWEATHER_API_KEY"),
    reason="OPENWEATHER_API_KEY is required for live verification",
)
async def test_openweather_live():
    weather = OpenWeather.from_environment()
    assert 0 <= (await weather.get_current(_LOCATION))["humidity"] <= 100
    assert await weather.get_forecast(_LOCATION, 1)
    assert await weather.get_hourly(_LOCATION, 1)
