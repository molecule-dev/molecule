"""Opt-in live checks for the Python bonds used with the molecule vendor sandbox."""

import os
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest

from molecule_api.bonds.alpha_vantage import AlphaVantageEquityPrices
from molecule_api.bonds.brave_web_search import BraveWebSearch
from molecule_api.bonds.coinmarketcap import CoinMarketCapCryptoPrices
from molecule_api.bonds.e2b_sandbox import E2BSandboxProvider
from molecule_api.bonds.mapbox_geolocation import MapboxGeolocation
from molecule_api.bonds.mixpanel_analytics import MixpanelAnalytics
from molecule_api.bonds.openexchange_fx import OpenExchangeFxRates
from molecule_api.bonds.polygon import PolygonEquityPrices
from molecule_api.bonds.remote_secrets import DopplerSecrets
from molecule_api.bonds.shipping_shippo import Shippo
from molecule_api.bonds.systemone_decisions import JevDecisions
from molecule_api.bonds.video_rooms_daily import DailyVideoRooms
from molecule_api.bonds.video_rooms_livekit import LiveKitVideoRooms

pytestmark = pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_ANCILLARY_VENDOR_LIVE") != "1",
    reason="Requires explicit opt-in to use the molecule vendor sandbox.",
)


def check(condition: bool, message: str) -> None:
    if not condition:
        pytest.fail(message, pytrace=False)


async def brave() -> None:
    result = await BraveWebSearch().search(
        "Python programming language", {"count": 1}
    )
    items = result["results"]
    check(
        len(items) == 1 and items[0]["url"].startswith("https://"),
        "Expected one normalized Brave search result.",
    )


async def mapbox() -> None:
    provider = MapboxGeolocation()
    results = await provider.geocode("Tallinn, Estonia")
    reverse = await provider.reverse_geocode(59.437, 24.7536)
    suggestions = await provider.autocomplete(
        "Tallinn", {"sessionToken": f"py-{uuid4().hex}"}
    )
    check(
        bool(results and reverse and suggestions),
        "Expected forward, reverse, and autocomplete results from Mapbox.",
    )


async def alpha_vantage() -> None:
    provider = AlphaVantageEquityPrices.from_environment()
    results = await provider.search_symbol("IBM")
    check(any(row["symbol"] == "IBM" for row in results), "IBM symbol was missing.")


async def polygon() -> None:
    provider = PolygonEquityPrices.from_environment()
    results = await provider.search_symbol("IBM")
    check(any(row["symbol"] == "IBM" for row in results), "IBM symbol was missing.")


async def coinmarketcap() -> None:
    provider = CoinMarketCapCryptoPrices.from_environment()
    result = await provider.get_price("bitcoin")
    check(result["price"] > 0, "Expected a positive CoinMarketCap quote.")
    first = await provider.list_coins({"page": 1, "limit": 1})
    second = await provider.list_coins({"page": 2, "limit": 1})
    check(
        bool(first and second and first[0]["symbol"] != second[0]["symbol"]),
        "Expected two distinct CoinMarketCap results across pages.",
    )


async def openexchange() -> None:
    provider = OpenExchangeFxRates.from_environment()
    check(await provider.get_rate("USD", "EUR") > 0, "USD to EUR rate was missing.")
    check("EUR" in await provider.list_supported_currencies(), "EUR was missing.")


async def shippo() -> None:
    status = await Shippo.from_environment().track_package("shippo", "SHIPPO_TRANSIT")
    check(status["status"] == "in_transit", "Expected Shippo's transit fixture.")


async def doppler() -> None:
    provider = DopplerSecrets(fallback_to_env=False)
    check(await provider.is_available(), "Doppler configuration retrieval failed.")


async def jev() -> None:
    result = await JevDecisions(timeout_ms=20_000).decide(
        {
            "state": "An apple is a fruit.",
            "questions": {
                "isFruit": {
                    "type": "yesNo",
                    "instructions": "Does the state describe a fruit?",
                }
            },
        }
    )
    check(
        isinstance(result["answers"]["isFruit"]["answer"], bool),
        "Expected a normalized Jev decision.",
    )


async def video_rooms(provider: DailyVideoRooms | LiveKitVideoRooms) -> None:
    name = f"py-live-{uuid4().hex[:16]}"
    expires = datetime.now(UTC) + timedelta(minutes=5)
    cleanup_needed = False
    try:
        check(await provider.get_room(name) is None, "Test room name already exists.")
        cleanup_needed = True
        room = await provider.create_room(
            {
                "name": name,
                "privacy": "private",
                "maxParticipants": 2,
                "expiresAt": expires,
                "recording": False,
            }
        )
        check(room["name"] == name, "Created room did not use the test name.")
        if isinstance(provider, DailyVideoRooms):
            check(room.get("recording") is False, "Daily did not disable recording.")
        loaded = await provider.get_room(name)
        check(
            bool(loaded and loaded["name"] == name and loaded["maxParticipants"] == 2),
            "Room lookup did not preserve the participant limit.",
        )
        token = await provider.create_meeting_token(
            name, {"userName": "py-guest", "expiresAt": expires}
        )
        check(bool(token), "Vendor did not return a guest token.")
        check(await provider.list_recordings(name) == [], "New room had recordings.")
    finally:
        try:
            if cleanup_needed:
                await provider.delete_room(name)
                check(await provider.get_room(name) is None, "Room cleanup failed.")
        finally:
            await provider.close()


async def daily() -> None:
    await video_rooms(DailyVideoRooms.from_environment())


async def livekit() -> None:
    await video_rooms(LiveKitVideoRooms.from_environment())


async def e2b() -> None:
    provider = E2BSandboxProvider()
    instance = await provider.create_ephemeral({"projectId": f"py-{uuid4().hex}"}, 60_000)
    try:
        result = await instance.exec("printf py-live-verification")
        check(
            result["exitCode"] == 0 and result["stdout"] == "py-live-verification",
            "The isolated E2B sandbox did not return the expected command result.",
        )
    finally:
        await provider.destroy(instance.id)
    check(await provider.describe(instance.id) is None, "E2B cleanup failed.")


@pytest.mark.parametrize(
    ("run", "bindings"),
    [
        pytest.param(brave, "BRAVE_SEARCH_API_KEY", id="brave"),
        pytest.param(mapbox, "MAPBOX_ACCESS_TOKEN", id="mapbox"),
        pytest.param(alpha_vantage, "ALPHA_VANTAGE_API_KEY", id="alpha-vantage"),
        pytest.param(polygon, "POLYGON_API_KEY", id="polygon"),
        pytest.param(coinmarketcap, "COINMARKETCAP_API_KEY", id="coinmarketcap"),
        pytest.param(openexchange, "OPENEXCHANGE_APP_ID", id="openexchange"),
        pytest.param(shippo, "SHIPPO_API_KEY", id="shippo"),
        pytest.param(doppler, "DOPPLER_TOKEN", id="doppler"),
        pytest.param(jev, "TYPESAFE_API_KEY", id="jev"),
        pytest.param(daily, "DAILY_CO_API_KEY", id="daily"),
        pytest.param(
            livekit, "LIVEKIT_API_KEY LIVEKIT_API_SECRET LIVEKIT_URL", id="livekit"
        ),
        pytest.param(e2b, "E2B_API_KEY", id="e2b"),
    ],
)
async def test_configured_ancillary_vendor(
    run: Callable[[], Awaitable[None]], bindings: str
) -> None:
    if missing := [name for name in bindings.split() if not os.getenv(name)]:
        pytest.skip("Missing vendor bindings " + ", ".join(missing))
    try:
        await run()
    except Exception as error:
        status = getattr(error, "status", None)
        status_message = f" (HTTP {status})" if type(status) is int else ""
        pytest.fail(type(error).__name__ + status_message, pytrace=False)


async def test_live_mixpanel_disposable_profile():
    """Identify a disposable sandbox profile and verify the deletion acknowledgement."""
    token = os.environ.get("MIXPANEL_TOKEN")
    if not token:
        pytest.skip("MIXPANEL_TOKEN is required for the Mixpanel profile check.")
    distinct_id = f"py-{uuid4().hex}"
    async with httpx.AsyncClient(base_url="https://api.mixpanel.com", timeout=15) as http:

        async def delete():
            response = await http.post(
                "/engage",
                params={"verbose": 1, "ip": 0},
                json=[{"$token": token, "$distinct_id": distinct_id, "$delete": ""}],
            )
            check(
                response.status_code == 200 and response.json().get("status") == 1,
                f"Mixpanel did not acknowledge profile deletion (HTTP {response.status_code}).",
            )

        try:
            await delete()
            provider = MixpanelAnalytics(token=token)
            try:
                await provider.identify(
                    {"userId": distinct_id, "traits": {"fixture": True}}
                )
            finally:
                try:
                    await provider.close()
                finally:
                    await delete()
        except Exception as error:
            pytest.fail(f"Mixpanel profile check failed ({type(error).__name__}).", pytrace=False)
