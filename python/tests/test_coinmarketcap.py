"""Verify the CoinMarketCap provider's wire contract using loopback requests."""

import json
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.coinmarketcap import (
    MAX_LISTINGS,
    CoinMarketCapCryptoPrices,
    CoinMarketCapRateLimitedError,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.crypto_prices import CryptoPricesProvider

OBSERVED = datetime(2026, 2, 1, 4, tzinfo=UTC)
TIME = OBSERVED.isoformat()
PRICE = {"price": 69, "market_cap": 234, "volume_24h": 45, "percent_change_24h": 2}
COIN = {
    "id": 8,
    "symbol": "TEST",
    "name": "Test Coin",
    "last_updated": TIME,
    "circulating_supply": 10,
    "quote": {"EUR": PRICE, "usd": {"price": 720}},
}


@pytest.fixture
def cmc(monkeypatch):
    credential = uuid4().hex
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path)
            endpoint = path.path.removeprefix("/v1/cryptocurrency/")
            query = {key: values[0] for key, values in parse_qs(path.query).items()}
            supplied = self.headers.get("X-CMC_PRO_API_KEY")
            requests.append((endpoint, query, supplied == credential, supplied is None))
            status, data = 200, {}
            if supplied != credential:
                status, data = 401, {"message": credential}
            elif endpoint == "listings/latest":
                if query["limit"] != str(MAX_LISTINGS):
                    data = [COIN, {**COIN, "id": 10, "quote": {}}]
                elif query["start"] == "1":
                    data = [{"id": number} for number in range(1, MAX_LISTINGS + 1)]
                else:
                    data = [{"id": MAX_LISTINGS + 1}]
            elif endpoint == "quotes/latest":
                match query.get("id", query.get("symbol")):
                    case "8":
                        data = {"8": COIN}
                    case "test":
                        data = {"TEST": [COIN, {**COIN, "id": 51}]}
                    case "overload":
                        status, data = 429, {"message": credential}
            elif endpoint == "quotes/historical" and query.get("id") == "8":
                data = {
                    "8": [
                        {
                            "quotes": [
                                {"timestamp": TIME, "quote": {"EUR": {"price": 64}}},
                                {"timestamp": TIME, "quote": {"USD": {"price": 100}}},
                            ]
                        }
                    ]
                }
            self.send_response(status)
            if status == 429:
                self.send_header("Retry-After", "3")
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"data": data}).encode())

        def log_message(self, _format, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            monkeypatch.setenv(
                "COINMARKETCAP_BASE_URL", f"http://127.0.0.1:{server.server_port}/v1"
            )
            monkeypatch.setenv("COINMARKETCAP_API_KEY", credential)
            yield requests, credential
        finally:
            server.shutdown()
            worker.join()


async def test_market_cap_numeric_id_round_trip_and_data_shapes(cmc):
    requests, _ = cmc
    provider = CoinMarketCapCryptoPrices.from_environment()
    assert isinstance(provider, CryptoPricesProvider)
    coins = await provider.list_coins(
        {"limit": 4, "page": 2, "order": "market-cap-asc", "vsCurrency": "eur"}
    )
    expected = {
        "id": "8",
        "vsCurrency": "eur",
        "price": 69,
        "change24h": 2,
        "asOf": OBSERVED,
    }
    assert coins[0] == {**expected, "symbol": "TEST", "name": "Test Coin", "rank": None}
    assert coins[1]["price"] == 0
    assert await provider.get_price(coins[0]["id"], "eur") == expected
    assert (await provider.get_price("test"))["price"] == 720
    assert await provider.get_historical(coins[0]["id"], 7, "eur") == [
        {"ts": OBSERVED, "price": 64}
    ]
    assert await provider.get_historical("absent", 2) == []
    assert await provider.get_market_stats("8", "eur") == {
        **expected,
        "marketCap": 234,
        "volume24h": 45,
        "circulatingSupply": 10,
        "totalSupply": None,
    }

    discovered = await provider.list_supported_symbols()
    assert (len(discovered), discovered[0], discovered[-1]) == (
        MAX_LISTINGS + 1,
        "1",
        str(MAX_LISTINGS + 1),
    )
    assert (await provider.get_price(discovered[7], "eur")) == expected
    assert all(authorized for _, _, authorized, _ in requests)
    assert requests[0][1] == {
        "start": "5",
        "limit": "4",
        "convert": "EUR",
        "sort": "market_cap",
        "sort_dir": "asc",
    }
    assert requests[1][1] == {"id": "8", "convert": "EUR"}
    assert requests[2][1] == {"symbol": "test", "convert": "USD"}
    historical = requests[3][1]
    assert historical["id"] == "8" and historical["convert"] == "EUR"
    assert datetime.fromisoformat(historical["time_end"]) - datetime.fromisoformat(
        historical["time_start"]
    ) == timedelta(days=7)
    assert requests[-2][1]["start"] == str(MAX_LISTINGS + 1)


async def test_market_cap_rate_limit_and_credential_redaction(cmc, monkeypatch):
    requests, credential = cmc
    provider = CoinMarketCapCryptoPrices.from_environment()
    with pytest.raises(CoinMarketCapRateLimitedError) as raised:
        await provider.get_price("overload")
    assert raised.value.retry_after_seconds == 3
    if credential in str(raised.value) or credential in repr(raised.value):
        pytest.fail("The vendor error leaked a credential")
    with pytest.raises(VendorError, match="returned no data"):
        await provider.get_price("unknown")
    with pytest.raises(VendorError, match="returned no price"):
        await provider.get_price("8", "cad")
    monkeypatch.delenv("COINMARKETCAP_API_KEY")
    with pytest.raises(VendorError, match="HTTP 401"):
        await CoinMarketCapCryptoPrices.from_environment().get_price("8")
    assert requests[-1][3]
