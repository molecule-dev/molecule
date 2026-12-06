"""Verify cross-rates, cache bonding, and FX feed contracts."""

import asyncio
import json
import os
import secrets
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest

from molecule_api.bonds.ecb_fx import EcbFxRates, parse_ecb_xml
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.memory_cache import MemoryCache
from molecule_api.bonds.openexchange_fx import OpenExchangeFxRates
from molecule_api.bonds.redis_cache import RedisCache
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.fx_rates import FxRates
from molecule_api.project import from_environment

_PREFIX = '<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope xmlns:gesmes="urn:ecb:gesmes"><Cube>'
_SUFFIX = "</Cube></gesmes:Envelope>"
_FRIDAY = '<Cube time="2026-03-06"><Cube currency="USD" rate="1.2"/><Cube currency="JPY" rate="160"/></Cube>'
_MONDAY = '<Cube time="2026-03-09"><Cube currency="USD" rate="1.25"/><Cube currency="JPY" rate="175"/></Cube>'


@pytest.fixture
def fx_stub():
    credential = secrets.token_hex(24)
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            return

        def do_GET(self):
            url = urlsplit(self.path)
            query = {key: values[0] for key, values in parse_qs(url.query).items()}
            auth = query.pop("app_id", None)
            requests.append((url.path, query, auth == credential))
            status, media = 200, "application/xml"
            if url.path == "/daily.xml":
                payload = _PREFIX + _MONDAY + _SUFFIX
            elif url.path == "/history.xml":
                payload = _PREFIX + _FRIDAY + _MONDAY + _SUFFIX
            else:
                media = "application/json"
                if auth != credential:
                    status, payload = 401, json.dumps({"description": credential})
                elif url.path == "/currencies.json":
                    payload = json.dumps(
                        {"JPY": "Japanese Yen", "EUR": "Euro", "USD": "US Dollar"}
                    )
                elif url.path.endswith("/2026-03-01.json"):
                    status, payload = (
                        400,
                        json.dumps({"error": True, "description": credential}),
                    )
                else:
                    publication = datetime(
                        2026, 3, 6 if "historical" in url.path else 9, tzinfo=UTC
                    )
                    payload = json.dumps(
                        {
                            "timestamp": publication.timestamp(),
                            "base": query["base"],
                            "rates": {"EUR": 0.8, "JPY": 140, "USD": 9},
                        }
                    )
            body = payload.encode()
            self.send_response(status)
            self.send_header("Content-Type", media)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", credential, requests
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture(params=["memory", "redis"])
async def fx_cache(request):
    if request.param == "memory":
        yield MemoryCache()
        return
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for the bonded FX cache check")
    cache = RedisCache.from_url(url)
    try:
        yield cache
    finally:
        await cache.close()


async def test_ecb_fx_weekend_cross_rates_and_shared_cache(fx_stub, fx_cache):
    url, _, requests = fx_stub
    provider = EcbFxRates(
        base_url=url, daily_path="daily.xml", historical_path="history.xml"
    )
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"cache": fx_cache, "fx-rates": provider}
    )
    facade = FxRates(app.state.bonds)
    assert facade.has_provider() and facade.get_provider() is provider
    resolved = await asyncio.gather(*(facade.get_daily_rates() for _ in range(3)))
    assert resolved[0]["rates"] == {"EUR": 1, "USD": 1.25, "JPY": 175}
    assert resolved[0]["asOf"] == datetime(2026, 3, 9, tzinfo=UTC)
    assert requests == [("/daily.xml", {}, False)]
    resolved[0]["rates"]["JPY"] = -1
    assert await facade.get_rate("USD", "JPY") == 140
    assert await facade.convert(2, "USD", "JPY") == 280
    assert await facade.list_supported_currencies() == ["EUR", "JPY", "USD"]
    assert await facade.get_rate("XYZ", "XYZ") == 1
    with pytest.raises(ValueError, match="target currency"):
        await facade.get_rate("EUR", "XYZ")
    weekend = await facade.get_daily_rates({"asOf": datetime(2026, 3, 8, tzinfo=UTC)})
    assert weekend["asOf"] == datetime(2026, 3, 6, tzinfo=UTC)
    assert requests[-1][0] == "/history.xml"
    reloaded = EcbFxRates(
        base_url=url,
        daily_path="daily.xml",
        historical_path="history.xml",
        cache=fx_cache,
    )
    assert await reloaded.get_daily_rates() == resolved[1]
    assert await reloaded.get_daily_rates({"asOf": weekend["asOf"]}) == weekend
    assert len(requests) == 2
    with pytest.raises(ValueError, match="90-day window"):
        await facade.get_daily_rates({"asOf": datetime(2020, 3, 8, tzinfo=UTC)})
    with pytest.raises(ValueError, match="document type"):
        parse_ecb_xml("<!DOCTYPE Cube []><Cube/>")


async def test_openexchange_fx_wire_cache_and_sanitized_errors(fx_stub, monkeypatch):
    url, credential, requests = fx_stub
    monkeypatch.setenv("OPENEXCHANGE_FX_BASE_URL", url)
    monkeypatch.setenv("OPENEXCHANGE_APP_ID", credential)
    bond = OpenExchangeFxRates.from_environment()
    rates = await bond.get_daily_rates()
    assert rates["pivot"] == "USD" and rates["rates"]["USD"] == 1
    assert await bond.get_daily_rates({"asOf": rates["asOf"]}) == rates
    assert await bond.convert(5, "USD", "EUR") == 4
    assert await bond.convert(-2, "EUR", "USD") == -2
    assert await bond.list_supported_currencies() == ["EUR", "JPY", "USD"]
    assert await bond.list_supported_currencies() == ["EUR", "JPY", "USD"]
    older = await bond.get_daily_rates(
        {"asOf": datetime(2026, 3, 6, 11, 0, tzinfo=UTC)}
    )
    assert older["asOf"] == datetime(2026, 3, 6, tzinfo=UTC)
    assert requests == [
        ("/latest.json", {"base": "USD"}, True),
        ("/currencies.json", {}, True),
        ("/historical/2026-03-06.json", {"base": "USD"}, True),
    ]
    with pytest.raises(VendorError) as error:
        await bond.get_daily_rates({"asOf": datetime(2026, 3, 1, tzinfo=UTC)})
    sanitized = credential not in str(error.value)
    assert sanitized and error.value.status == 400
    monkeypatch.delenv("OPENEXCHANGE_APP_ID")
    with pytest.raises(VendorError) as error:
        await OpenExchangeFxRates.from_environment().get_daily_rates()
    assert error.value.code == "MISSING_API_KEY"


async def test_live_ecb_reference_feed():
    if os.getenv("MOLECULE_TEST_ECB_LIVE") != "1":
        pytest.skip("MOLECULE_TEST_ECB_LIVE enables the public ECB request")
    snapshot = await EcbFxRates().get_daily_rates()
    assert snapshot["pivot"] == "EUR"
    assert snapshot["rates"]["EUR"] == 1 and snapshot["rates"]["USD"] > 0


async def test_live_openexchange_with_configured_key():
    if not os.getenv("OPENEXCHANGE_APP_ID"):
        pytest.skip("OPENEXCHANGE_APP_ID is required for live verification")
    snapshot = await OpenExchangeFxRates.from_environment().get_daily_rates()
    assert snapshot["pivot"] == "USD"
    assert snapshot["rates"]["USD"] == 1 and snapshot["rates"]["EUR"] > 0
