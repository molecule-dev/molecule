"""Verify CoinGecko market data and authentication against a local HTTP stub."""

import json
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.coingecko import (
    CoinGeckoCryptoPrices,
    CoinGeckoRateLimitedError,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.crypto_prices import CryptoPrices

TIME = datetime(2026, 1, 1, tzinfo=UTC)
COIN_ID = "wrapped/coin"


@pytest.fixture
def coingecko(monkeypatch):
    credential = uuid4().hex
    requests = []
    responses = {
        "/coins/markets": [
            {
                "id": COIN_ID,
                "symbol": "coin",
                "name": "Wrapped Coin",
                "current_price": 31,
                "market_cap_rank": None,
                "price_change_percentage_24h": -3.2,
                "last_updated": TIME.isoformat(),
            }
        ],
        "/coins/list": [{"id": COIN_ID}, {"id": "other"}],
        "/coins/wrapped%2Fcoin/market_chart": {
            "prices": [[TIME.timestamp() * 1000, 27]]
        },
        "/coins/wrapped%2Fcoin": {
            "last_updated": TIME.isoformat(),
            "market_data": {
                "current_price": {"eur": 31},
                "market_cap": {"eur": 1550},
                "total_volume": {"eur": 621},
                "circulating_supply": 50,
                "total_supply": None,
                "price_change_percentage_24h": -3.2,
            },
        },
    }

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path)
            query = parse_qs(path.query)
            supplied = self.headers.get("x-cg-pro-api-key")
            requests.append(
                (path.path, query, supplied == credential, supplied is None)
            )
            status, body, retry = 200, responses.get(path.path, {}), None
            if path.path == "/simple/price":
                match query.get("ids"):
                    case ["try-later"]:
                        status, body, retry = 429, {"message": credential}, "7"
                    case ["invalid-retry"]:
                        status, body, retry = 429, {}, "later"
                    case ["past-retry"]:
                        status, body, retry = 429, {}, "Thu, 01 Jan 1970 00:00:00 GMT"
                    case [value] if value == COIN_ID:
                        body = {
                            COIN_ID: {
                                "eur": 31,
                                "eur_24h_change": -3.2,
                                "last_updated_at": TIME.timestamp(),
                            }
                        }
            self.send_response(status)
            if retry:
                self.send_header("Retry-After", retry)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def log_message(self, _format, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            monkeypatch.setenv(
                "COINGECKO_BASE_URL", f"http://127.0.0.1:{server.server_port}"
            )
            monkeypatch.setenv("COINGECKO_API_KEY", credential)
            yield requests, credential
        finally:
            server.shutdown()
            worker.join()


async def test_market_data_operations_across_the_bond(coingecko, monkeypatch):
    requests, _ = coingecko
    registry = BondRegistry()
    prices = CryptoPrices(registry)
    assert not prices.has_provider()
    with pytest.raises(LookupError):
        prices.get_provider()
    provider = CoinGeckoCryptoPrices.from_environment()
    prices.set_provider(provider)
    assert prices.has_provider() and prices.get_provider() is provider

    quote = {
        "id": COIN_ID,
        "vsCurrency": "eur",
        "price": 31,
        "change24h": -3.2,
        "asOf": TIME,
    }
    assert await prices.get_price(COIN_ID, "eur") == quote
    assert await prices.list_coins(
        {"vsCurrency": "eur", "limit": 4, "page": 2, "order": "market-cap-asc"}
    ) == [{**quote, "symbol": "coin", "name": "Wrapped Coin", "rank": None}]
    assert await prices.get_historical(COIN_ID, 3, "eur") == [{"ts": TIME, "price": 27}]
    assert await prices.get_market_stats(COIN_ID, "eur") == {
        **quote,
        "marketCap": 1550,
        "volume24h": 621,
        "circulatingSupply": 50,
        "totalSupply": None,
    }
    assert all(authorized for _, _, authorized, _ in requests)
    assert requests[0][1] == {
        "ids": [COIN_ID],
        "vs_currencies": ["eur"],
        "include_24hr_change": ["true"],
        "include_last_updated_at": ["true"],
    }
    assert requests[1][1]["order"] == ["market_cap_asc"]
    assert requests[1][1]["per_page"] == ["4"]
    assert requests[1][1]["page"] == ["2"]
    assert requests[2][:2] == (
        "/coins/wrapped%2Fcoin/market_chart",
        {"vs_currency": ["eur"], "days": ["3"]},
    )
    assert requests[3][0] == "/coins/wrapped%2Fcoin"
    monkeypatch.delenv("COINGECKO_API_KEY")
    prices.set_provider(CoinGeckoCryptoPrices.from_environment())
    assert await prices.list_supported_symbols() == [COIN_ID, "other"]
    assert requests[-1] == ("/coins/list", {}, False, True)


async def test_rate_limit_retry_after_and_missing_prices(coingecko):
    _, credential = coingecko
    provider = CoinGeckoCryptoPrices.from_environment()
    for coin_id, seconds in [
        ("try-later", 7),
        ("past-retry", 0),
        ("invalid-retry", None),
    ]:
        with pytest.raises(CoinGeckoRateLimitedError) as raised:
            await provider.get_price(coin_id)
        assert raised.value.status == 429 and raised.value.code == "RATE_LIMITED"
        assert raised.value.retry_after_seconds == seconds
        if credential in str(raised.value) or credential in repr(raised.value):
            pytest.fail("The vendor error leaked a credential")
    with pytest.raises(VendorError, match="returned no price"):
        await provider.get_price("missing")
