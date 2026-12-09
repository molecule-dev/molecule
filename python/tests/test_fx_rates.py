"""Verify cross-rates, cache bonding, and FX feed contracts."""

import asyncio
import json
import os
import secrets
import shutil
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.ecb_fx import EcbFxRates, compute_rate, parse_ecb_xml
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.memory_cache import MemoryCache
from molecule_api.bonds.openexchange_fx import OpenExchangeFxRates
from molecule_api.bonds.openexchange_fx import compute_rate as compute_openexchange_rate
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
            if (
                url.path.endswith(".xml")
                and self.headers.get("Accept") != "application/xml, text/xml"
            ):
                status, payload = 406, "Unsupported XML accept header"
            elif url.path == "/daily.xml":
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
    cache = RedisCache.from_url(url, prefix=f"fx-parity:{uuid4()}:")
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


async def test_ecb_reads_typescript_cache_entries(fx_cache):
    key = "molecule:fx-rates:ecb:latest"
    expected = {
        "pivot": "EUR",
        "asOf": datetime(2026, 3, 9, tzinfo=UTC),
        "rates": {"EUR": 1, "JPY": 175},
    }
    await fx_cache.set(
        key, {"asOf": "2026-03-09T00:00:00.000Z", "rates": expected["rates"]}
    )
    try:
        assert await EcbFxRates(cache=fx_cache).get_daily_rates() == expected
    finally:
        await fx_cache.delete(key)


async def test_openexchange_reads_typescript_cache_entries(fx_cache):
    key = "molecule:fx-rates:openexchange:latest"
    expected = {
        "pivot": "USD",
        "asOf": datetime(2026, 3, 9, tzinfo=UTC),
        "rates": {"USD": 1, "EUR": 0.8},
    }
    await fx_cache.set(
        key,
        {"asOf": "2026-03-09T00:00:00.000Z", "base": "USD", "rates": expected["rates"]},
    )
    bond = OpenExchangeFxRates(cache=fx_cache)
    try:
        assert await bond.get_daily_rates() == expected
        await bond.snapshots.set("latest", expected)
        assert (await fx_cache.get(key))["base"] == "USD"
    finally:
        await fx_cache.delete(key)


async def test_ecb_xml_and_rates_match_original_typescript(fx_stub):
    node = shutil.which("node")
    dependencies = os.getenv("MOLECULE_TEST_ECB_JS_DIR") or os.getenv(
        "MOLECULE_TEST_FEED_JS_DIR"
    )
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/fx-rates/ecb/src/provider.ts"
    )
    if not node or not dependencies or not source.is_file():
        pytest.skip("Node and the pinned original ECB XML provider are required")
    url, _, requests = fx_stub
    xml = _PREFIX + _FRIDAY + _MONDAY + _SUFFIX
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { registerHooks } from 'node:module';
        import { pathToFileURL } from 'node:url';
        const parentURL = pathToFileURL(process.argv[2] + '/package.json').href;
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === '@molecule/api-bond') return {
            url: 'data:text/javascript,export const get = () => undefined; export const isBonded = () => false;', shortCircuit: true,
          };
          if (specifier === 'fast-xml-parser') return next(specifier, { ...context, parentURL });
          return next(specifier, context);
        } });
        const { createProvider, computeRate, parseEcbXml } = await import(process.argv[1]);
        const provider = createProvider({baseUrl: process.argv[3], dailyPath: 'daily.xml', historicalPath: 'history.xml'});
        const sample = parseEcbXml(process.argv[4]);
        const latest = await provider.getDailyRates();
        const fallback = await provider.getDailyRates({asOf: new Date('2026-03-08T23:45:00Z')});
        const converted = await provider.convert(-5, 'EUR', 'USD');
        const rate = computeRate(sample[0], 'USD', 'JPY');
        const currencies = await provider.listSupportedCurrencies();
        let missing;
        try { await provider.getRate('XXX', 'EUR'); } catch (error) { missing = error.message; }
        console.log(JSON.stringify({ sample, latest, fallback, converted, rate, currencies, missing }));
        """,
        source.as_uri(),
        dependencies,
        url,
        xml,
        env={},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(process.communicate(), 15)
    assert process.returncode == 0, diagnostic.decode()

    def encode_snapshot(snapshot):
        return {
            **snapshot,
            "asOf": snapshot["asOf"]
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }

    sample = parse_ecb_xml(xml)
    bond = EcbFxRates(
        base_url=url, daily_path="daily.xml", historical_path="history.xml"
    )
    latest = await bond.get_daily_rates()
    fallback = await bond.get_daily_rates(
        {"asOf": datetime(2026, 3, 8, 23, 45, tzinfo=UTC)}
    )
    with pytest.raises(ValueError) as missing:
        await bond.get_rate("XXX", "EUR")
    assert {
        "sample": [
            encode_snapshot({k: v for k, v in row.items() if k != "pivot"})
            for row in sample
        ],
        "latest": encode_snapshot(latest),
        "fallback": encode_snapshot(fallback),
        "converted": await bond.convert(-5, "EUR", "USD"),
        "rate": compute_rate(sample[0], "USD", "JPY"),
        "currencies": await bond.list_supported_currencies(),
        "missing": str(missing.value),
    } == json.loads(output)
    assert [call[0] for call in requests] == ["/daily.xml", "/history.xml"] * 2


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


async def test_openexchange_rates_and_authenticated_requests_match_typescript(fx_stub):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/fx-rates/openexchange/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("Node and the original Open Exchange Rates provider are required")
    url, credential, requests = fx_stub
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === './secrets.js' && context.parentURL === process.argv[1]) {
            return next('./secrets.ts', context);
          }
          if (specifier === '@molecule/api-secrets') return {
            url: 'data:text/javascript,export const registerSecrets = () => undefined;', shortCircuit: true,
          };
          if (specifier === '@molecule/api-bond') return {
            url: 'data:text/javascript,export const get = () => undefined; export const isBonded = () => false;', shortCircuit: true,
          };
          return next(specifier, context);
        } });
        const { baseUrl, appId } = JSON.parse(readFileSync(0, 'utf8'));
        const { createProvider, computeRate, snapshotFromBody } = await import(process.argv[1]);
        const { fxRatesOpenexchangeSecretDefinitions: definitions } = await import(new URL('./secrets.ts', process.argv[1]));
        const provider = createProvider({ baseUrl, base: 'NZD', appId });
        const daily = await provider.getDailyRates();
        const date = day => ({asOf: new Date(`2026-03-${day}T03:00:00+01:00`)});
        const historical = await provider.getDailyRates(date('06'));
        const matching = await provider.getDailyRates(date('09'));
        const supported = await provider.listSupportedCurrencies();
        const converted = await provider.convert(-2, 'EUR', 'NZD');
        const sample = snapshotFromBody({ base: 'NZD', timestamp: 1, rates: { NZD: 9, EUR: 0.8 } });
        const rate = computeRate(sample, 'EUR', 'NZD');
        let rejected = false;
        try { await provider.getDailyRates(date('01')); } catch (error) {
          rejected = !error.message.includes(appId) && error.message.includes('400');
        }
        console.log(JSON.stringify({ daily, historical, matching, supported, converted, rate, rejected, definitions }));
        """,
        source.as_uri(),
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, _diagnostic = await asyncio.wait_for(
        process.communicate(json.dumps({"baseUrl": url, "appId": credential}).encode()),
        15,
    )
    assert process.returncode == 0, (
        "The TypeScript Open Exchange Rates fixture did not finish"
    )

    def date(day):
        return {"asOf": datetime(2026, 3, day, 2, tzinfo=UTC)}

    def encode(snapshot):
        return {
            **snapshot,
            "asOf": snapshot["asOf"]
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }

    bond = OpenExchangeFxRates(credential, base="NZD", base_url=url)
    daily = await bond.get_daily_rates()
    historical = await bond.get_daily_rates(date(6))
    matching = await bond.get_daily_rates(date(9))
    supported = await bond.list_supported_currencies()
    converted = await bond.convert(-2, "EUR", "NZD")
    with pytest.raises(VendorError) as upstream:
        await bond.get_daily_rates(date(1))
    rejected = credential not in str(upstream.value) and upstream.value.status == 400
    definition = bond.secret_definitions[0]
    expected = json.loads(output)
    assert {
        "daily": encode(daily),
        "historical": encode(historical),
        "matching": encode(matching),
        "supported": supported,
        "converted": converted,
        "rate": compute_openexchange_rate(daily, "EUR", "NZD"),
        "rejected": rejected,
        "definitions": [
            {
                "key": definition.key,
                "description": definition.description,
                "helpUrl": definition.help_url,
                "required": definition.required,
            }
        ],
    } == expected
    assert (
        requests
        == [
            ("/latest.json", {"base": "NZD"}, True),
            ("/historical/2026-03-06.json", {"base": "NZD"}, True),
            ("/currencies.json", {}, True),
            ("/historical/2026-03-01.json", {"base": "NZD"}, True),
        ]
        * 2
    )


async def test_live_ecb_reference_feed():
    if os.getenv("MOLECULE_TEST_ECB_LIVE") != "1":
        pytest.skip("MOLECULE_TEST_ECB_LIVE enables the public ECB request")
    bond = EcbFxRates()
    snapshot = await bond.get_daily_rates()
    assert snapshot["pivot"] == "EUR"
    assert snapshot["rates"]["EUR"] == 1 and snapshot["rates"]["USD"] > 0
    earlier = snapshot["asOf"] - timedelta(days=7)
    historical = await bond.get_daily_rates({"asOf": earlier})
    assert historical["asOf"] <= earlier
    assert historical["rates"]["EUR"] == 1 and historical["rates"]["USD"] > 0


async def test_live_openexchange_with_configured_key():
    if not os.getenv("OPENEXCHANGE_APP_ID"):
        pytest.skip("OPENEXCHANGE_APP_ID is required for live verification")
    snapshot = await OpenExchangeFxRates.from_environment().get_daily_rates()
    assert snapshot["pivot"] == "USD"
    assert snapshot["rates"]["USD"] == 1 and snapshot["rates"]["EUR"] > 0
