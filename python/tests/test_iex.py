"""Verify the retired IEX Cloud provider against a local HTTP stub."""

import json
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.iex import IexEquityPrices
from molecule_api.bonds.json_http import VendorError
from molecule_api.equity_prices import EquityPricesProvider


@pytest.fixture
def iex():
    credential = uuid4().hex
    requests = []
    responses = {
        "/stable/stock/BRK%2FB/quote": (
            200,
            {"close": 43.5, "latestUpdate": 1740787200000, "primaryExchange": "NYSE"},
        ),
        "/stable/stock/BRK%2FB/chart/1d": (
            200,
            [
                {"date": "2026-03-08", "minute": "18:03", "close": 42},
                {"date": "2026-03-08"},
                {"date": "invalid", "close": 21},
            ],
        ),
        "/stable/stock/BRK%2FB/company": (200, {"symbol": "BRK.B"}),
        "/stable/stock/BRK%2FB/stats": (
            200,
            {"marketcap": 300, "peRatio": 8, "ttmEPS": 4, "dividendYield": 2.5},
        ),
        "/stable/search/Berkshire%20Inc": (
            200,
            [
                {
                    "symbol": "BRK.B",
                    "securityName": "Berkshire Inc",
                    "exchange": "NYSE",
                },
                {},
            ],
        ),
        "/stable/stock/QUOTA/quote": (402, {"error": credential}),
        "/stable/stock/FAIL/quote": (500, {"error": credential}),
    }

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            path = urlsplit(self.path)
            authenticated = parse_qs(path.query).get("token") == [credential]
            requests.append((path.path, authenticated))
            status, body = responses.get(path.path, (404, {}))
            self.send_response(status if authenticated else 403)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def log_message(self, _format, *args):
            # The vendor credential travels in the query, so keep request logging disabled.
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield (
                IexEquityPrices(
                    credential, base_url=f"http://127.0.0.1:{server.server_port}/stable"
                ),
                requests,
                credential,
            )
        finally:
            server.shutdown()
            worker.join()


async def test_retired_provider_against_stub(iex):
    provider, requests, _ = iex
    assert isinstance(provider, EquityPricesProvider)
    assert await provider.get_quote("BRK/B") == {
        "symbol": "BRK/B",
        "price": 43.5,
        "currency": "USD",
        "ts": datetime(2025, 3, 1, tzinfo=UTC),
        "exchange": "NYSE",
    }
    assert await provider.get_historical("BRK/B", "1d") == [
        {"ts": datetime(2026, 3, 8, 18, 3, tzinfo=UTC), "close": 42}
    ]
    assert await provider.get_fundamentals("BRK/B") == {
        "symbol": "BRK.B",
        "marketCap": 300,
        "peRatio": 8,
        "eps": 4,
        "dividendYield": 0.025,
    }
    assert await provider.search_symbol("Berkshire Inc") == [
        {"symbol": "BRK.B", "name": "Berkshire Inc", "exchange": "NYSE"}
    ]
    assert await provider.list_supported_exchanges() == [
        "NYSE",
        "NASDAQ",
        "AMEX",
        "BATS",
        "NYSE ARCA",
        "IEX",
        "OTC",
    ]
    assert len(requests) == 5
    assert all(authorized for _, authorized in requests)


async def test_vendor_failure_codes_keep_credentials_private(iex, monkeypatch):
    provider, _, credential = iex
    for symbol, code, status in (
        ("QUOTA", "RATE_LIMITED", 402),
        ("FAIL", "UPSTREAM_ERROR", 500),
    ):
        with pytest.raises(VendorError) as raised:
            await provider.get_quote(symbol)
        assert raised.value.code == code
        assert raised.value.status == status
        assert credential not in str(raised.value)
        assert credential not in repr(raised.value)
    monkeypatch.delenv("IEX_API_KEY", raising=False)
    with pytest.raises(VendorError) as missing:
        await IexEquityPrices().get_quote("BRK/B")
    assert missing.value.code == "MISSING_API_KEY"
