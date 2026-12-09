"""Verify equity bond wire contracts and safe handling of vendor credentials."""

import asyncio
import json
import os
import secrets
import shutil
from collections import Counter
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.alpha_vantage import AlphaVantageEquityPrices
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.polygon import PolygonEquityPrices
from molecule_api.equity_prices import EquityPrices


@pytest.fixture
def vendor_stub():
    credential = secrets.token_hex(24)
    observed = []

    def alpha(query):
        op = query["function"]
        if query.get("symbol") == "THROTTLED":
            return 200, {"Information": "Thank you for using Alpha Vantage"}
        if query.get("symbol") == "BAD":
            return 200, {"Error Message": credential}
        if op == "GLOBAL_QUOTE":
            return 200, {
                "Global Quote": {
                    "01. symbol": "XYZ",
                    "05. price": "4.50",
                    "07. latest trading day": "2026-03-09",
                }
            }
        if op == "OVERVIEW":
            return 200, {
                "Symbol": "XYZ",
                "Currency": "USD",
                "MarketCapitalization": "1234000",
                "PERatio": "None",
                "EPS": "0.3",
                "DividendYield": "0.02",
            }
        if op == "SYMBOL_SEARCH":
            return 200, {
                "bestMatches": [
                    {
                        "1. symbol": "XYZ",
                        "2. name": "Example",
                        "4. region": "United States",
                        "8. currency": "USD",
                    }
                ]
            }
        if op == "TIME_SERIES_INTRADAY":
            return 200, {
                "Time Series (60min)": {
                    f"2026-03-09 {hour:02}:00:00": {"4. close": str(hour)}
                    for hour in reversed(range(10))
                }
            }
        return 200, {
            "Time Series (Daily)": {
                "2026-03-09": {"4. close": "4.50"},
                "2026-03-08": {"4. close": "None"},
                "2026-03-07": {"4. close": "3.25"},
            }
        }

    def polygon(path):
        if path.endswith("/THROTTLED"):
            return 429, {"error": credential}
        if path.endswith("/BAD"):
            return 200, {"status": "ERROR", "error": credential}
        if path.endswith("/NOQUOTE") and "/trade/" in path:
            return 404, {"error": credential}
        if "/trade/" in path:
            return 200, {
                "status": "DELAYED",
                "ticker": "XYZ",
                "results": {"p": 15, "t": 1773014400123456789},
            }
        if "/aggs/" in path:
            return 200, {
                "results": [
                    {"c": 4, "t": 1773014400000},
                    {"c": 5, "t": 1773100800000},
                    {"c": None},
                ]
            }
        if path.endswith("/exchanges"):
            return 200, {
                "results": [
                    {"type": "exchange", "acronym": "NYSE"},
                    {"mic": "XLON"},
                    {"type": "exchange", "acronym": "NYSE"},
                    {"type": "trf", "mic": "EXCLUDED"},
                ]
            }
        if path.endswith("/financials"):
            return 200, {
                "results": [
                    {
                        "financials": {
                            "income_statement": {
                                "diluted_earnings_per_share": {"value": 3},
                                "basic_earnings_per_share": {"value": 5},
                            }
                        }
                    }
                ]
            }
        if path.endswith("/tickers"):
            return 200, {
                "results": [
                    {
                        "ticker": "XYZ",
                        "name": "Example",
                        "primary_exchange": "XNYS",
                        "currency_name": "usd",
                    },
                    {"ticker": "INVALID"},
                ]
            }
        return 200, {
            "results": {"ticker": "XYZ", "market_cap": 500, "currency_name": "usd"}
        }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            return

        def do_GET(self):
            request = urlsplit(self.path)
            params = {
                name: values[0] for name, values in parse_qs(request.query).items()
            }
            path = unquote(request.path)
            expected_key = "apikey" if path == "/query" else "apiKey"
            authenticated = params.pop(expected_key, None) == credential
            observed.append((path, params, authenticated))
            if params.get("symbol") == "REDIRECT" or path.endswith("/REDIRECT"):
                self.send_response(302)
                self.send_header("Location", "/redirect-must-not-be-followed")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status, body = alpha(params) if path == "/query" else polygon(path)
            encoded = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(encoded)))
            if status == 429:
                self.send_header("Retry-After", "2.4")
            self.end_headers()
            self.wfile.write(encoded)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", credential, observed
        finally:
            server.shutdown()
            thread.join()


async def test_alpha_vantage_wire_contract_and_registry_dispatch(
    vendor_stub, monkeypatch
):
    host, credential, observed = vendor_stub
    monkeypatch.setenv("ALPHA_VANTAGE_BASE_URL", host)
    monkeypatch.setenv("ALPHA_VANTAGE_API_KEY", credential)
    facade = EquityPrices(BondRegistry())
    assert not facade.has_provider()
    with pytest.raises(LookupError):
        await facade.get_quote("XYZ")
    provider = AlphaVantageEquityPrices.from_environment()
    facade.set_provider(provider)
    assert facade.get_provider() is provider and facade.has_provider()
    result = await facade.get_quote("XYZ")
    assert result == {
        "symbol": "XYZ",
        "price": 4.5,
        "currency": "USD",
        "ts": datetime(2026, 3, 9, tzinfo=UTC),
    }
    assert [bar["close"] for bar in await facade.get_historical("XYZ", "1d")] == list(
        range(2, 10)
    )
    assert [bar["close"] for bar in await facade.get_historical("XYZ", "max")] == [
        3.25,
        4.5,
    ]
    assert await facade.get_fundamentals("XYZ") == {
        "symbol": "XYZ",
        "marketCap": 1234000,
        "eps": 0.3,
        "dividendYield": 0.02,
        "currency": "USD",
    }
    assert (await facade.search_symbol("Example & more"))[0][
        "exchange"
    ] == "United States"
    assert "NYSE MKT" in await facade.list_supported_exchanges()
    with pytest.raises(VendorError) as error:
        await facade.get_quote("THROTTLED")
    assert error.value.code == "RATE_LIMITED"
    with pytest.raises(VendorError) as error:
        await facade.get_quote("BAD")
    sanitized = credential not in str(error.value)
    assert sanitized and error.value.code == "UPSTREAM_ERROR"
    assert all(record[2] for record in observed)
    assert observed[1][1] == {
        "function": "TIME_SERIES_INTRADAY",
        "symbol": "XYZ",
        "outputsize": "compact",
        "interval": "60min",
    }
    assert observed[2][1]["outputsize"] == "full"
    assert observed[4][1]["keywords"] == "Example & more"
    monkeypatch.delenv("ALPHA_VANTAGE_API_KEY")
    with pytest.raises(VendorError) as error:
        await facade.get_quote("XYZ")
    assert error.value.code == "MISSING_API_KEY"


async def test_polygon_wire_contract_and_optional_quote(vendor_stub, monkeypatch):
    host, credential, observed = vendor_stub
    monkeypatch.setenv("POLYGON_BASE_URL", host)
    monkeypatch.setenv("POLYGON_API_KEY", credential)
    provider = PolygonEquityPrices.from_environment()
    quote = await provider.get_quote("XYZ")
    assert quote["price"] == 15 and quote["ts"].microsecond == 123000
    bars = await provider.get_historical("A/B", "5d")
    assert [item["close"] for item in bars] == [4, 5]
    assert "/ticker/A/B/range/30/minute/" in observed[1][0]
    assert observed[1][1] == {"sort": "asc", "limit": "5000", "adjusted": "true"}
    assert await provider.search_symbol("Example") == [
        {"symbol": "XYZ", "name": "Example", "exchange": "XNYS", "currency": "USD"}
    ]
    assert await provider.get_fundamentals("XYZ") == {
        "symbol": "XYZ",
        "marketCap": 500,
        "eps": 3,
        "peRatio": 5,
        "currency": "USD",
    }
    assert "peRatio" not in await provider.get_fundamentals("NOQUOTE")
    assert await provider.list_supported_exchanges() == ["NYSE", "XLON"]
    with pytest.raises(VendorError) as error:
        await provider.get_quote("THROTTLED")
    assert error.value.code == "RATE_LIMITED" and error.value.retry_after_seconds == 3
    with pytest.raises(VendorError) as error:
        await provider.get_quote("BAD")
    sanitized = credential not in str(error.value)
    assert sanitized and error.value.code == "UPSTREAM_ERROR"
    assert all(record[2] for record in observed)


@pytest.mark.parametrize(
    ("name", "factory"),
    [("alpha-vantage", AlphaVantageEquityPrices), ("polygon", PolygonEquityPrices)],
)
async def test_original_equity_provider_uses_the_same_authenticated_requests(
    vendor_stub, name, factory,
):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / f"packages/api/bonds/equity-prices/{name}/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("The original TypeScript equity provider is required")
    origin, key, observed = vendor_stub
    provider = factory(key, base_url=origin)
    results = [
        await provider.get_quote("XYZ"),
        await provider.get_historical("A/B", "5d"),
        await provider.get_historical("XYZ", "max"),
        await provider.search_symbol("Example & more"),
        await provider.get_fundamentals("XYZ"),
        await provider.list_supported_exchanges(),
    ]
    if name == "polygon":
        results.append(await provider.get_fundamentals("NOQUOTE"))
    errors = []
    for symbol in ("THROTTLED", "BAD", "REDIRECT"):
        with pytest.raises(VendorError) as caught:
            await provider.get_quote(symbol)
        failure = caught.value
        assert key not in str(failure)
        errors.append([failure.code, failure.retry_after_seconds])
    native = list(observed)
    observed.clear()
    script = """
        import { registerHooks } from 'node:module';
        import { readFileSync } from 'node:fs';
        registerHooks({ resolve(name, context, next) {
          if (name === '@molecule/api-secrets') {
            return {url:'data:text/javascript,export function registerSecrets(){}', shortCircuit:true};
          }
          if (name.startsWith('./') && name.endsWith('.js')) {
            return next(name.slice(0, -2) + 'ts', context);
          }
          return next(name, context);
        }});
        const {createProvider} = await import(process.argv[1]);
        const {origin, name} = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({baseUrl:origin});
        const results = [
          await provider.getQuote('XYZ'), await provider.getHistorical('A/B', '5d'),
          await provider.getHistorical('XYZ', 'max'), await provider.searchSymbol('Example & more'),
          await provider.getFundamentals('XYZ'), await provider.listSupportedExchanges(),
        ];
        if (name === 'polygon') results.push(await provider.getFundamentals('NOQUOTE'));
        const errors = [];
        for (const symbol of ['THROTTLED', 'BAD', 'REDIRECT']) {
          try { await provider.getQuote(symbol); }
          catch (error) {
            const key = process.env.POLYGON_API_KEY ?? process.env.ALPHA_VANTAGE_API_KEY;
            if (error.message.includes(key)) throw Error('A vendor credential reached a diagnostic');
            errors.push([error.cause?.code, error.cause?.retryAfterSeconds ?? null]);
          }
        }
        process.stdout.write(JSON.stringify({results, errors}));
    """
    key_name = "POLYGON_API_KEY" if name == "polygon" else "ALPHA_VANTAGE_API_KEY"
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, source.as_uri(),
        env={"PATH": os.environ.get("PATH", os.defpath), key_name: key, "TZ": "Pacific/Auckland"},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"origin": origin, "name": name}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 15)
    assert process.returncode == 0, "The original equity provider fixture failed"
    assert key.encode() not in output + diagnostics
    expected = json.dumps(
        {"results": results, "errors": errors},
        default=lambda value: value.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    )
    assert json.loads(output) == json.loads(expected)
    assert Counter(json.dumps(row, sort_keys=True) for row in observed) == Counter(
        json.dumps(row, sort_keys=True) for row in native
    )
    assert all(authenticated for _, _, authenticated in observed)


@pytest.mark.parametrize(
    "name, factory",
    [
        ("ALPHA_VANTAGE_API_KEY", AlphaVantageEquityPrices),
        ("POLYGON_API_KEY", PolygonEquityPrices),
    ],
)
async def test_equity_quote_with_configured_vendor_key(name, factory):
    if not os.getenv(name):
        pytest.skip(f"{name} is required for live verification")
    quote = await factory.from_environment().get_quote("AAPL")
    assert (
        quote["symbol"] == "AAPL" and quote["price"] > 0 and quote["currency"] == "USD"
    )
