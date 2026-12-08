"""Wearable OAuth, storage isolation, and normalization over vendor wire fixtures."""

import asyncio
import json
import os
from base64 import b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.fitbit_wearable import FitbitWearable, sha256_base64_url
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.managed_wearables import ManagedFitbitWearable
from molecule_api.bonds.oura_wearable import OuraWearable, decode_oura_hypnogram
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.wearable_store import DatabaseWearableStore
from molecule_api.project import from_environment
from molecule_api.wearable import UserConnection, Wearables

_DAY = "2026-04-02"


class Credentials:
    def __init__(self):
        self.records = {}

    async def read(self, user, provider):
        return self.records.get((user, provider))

    async def write(self, provider, connection):
        self.records[connection.userId, provider] = connection

    async def remove(self, user, provider):
        self.records.pop((user, provider), None)


class Verifiers:
    def __init__(self):
        self.records = {}

    async def put(self, state, verifier):
        self.records[state] = verifier

    async def take(self, key):
        return self.records.pop(key, None)


@pytest.fixture
def wearable_server():
    received = []
    fitbit = {
        "/1/user/-/activities/date/2026-04-02.json": {
            "summary": {
                "steps": 80,
                "caloriesOut": 150,
                "fairlyActiveMinutes": 4,
                "veryActiveMinutes": 5,
                "lightlyActiveMinutes": 3,
                "distances": [
                    {"activity": "walk", "distance": 0.02},
                    {"activity": "total", "distance": 0.09},
                ],
            }
        },
        "/1/user/-/sleep/date/2026-04-02.json": {
            "sleep": [
                {
                    "logId": 42,
                    "startTime": "2026-04-02T00:10:00Z",
                    "endTime": "2026-04-02T07:10:00Z",
                    "duration": 25_200_000,
                    "efficiency": 90,
                    "isMainSleep": True,
                    "levels": {
                        "summary": {"wake": {"minutes": 10}},
                        "data": [
                            {
                                "level": "wake",
                                "dateTime": "2026-04-02T00:10:00Z",
                                "seconds": 30,
                            }
                        ],
                    },
                }
            ]
        },
        "/1/user/-/activities/heart/date/2026-04-02/1d.json": {
            "activities-heart": [
                {
                    "value": {
                        "restingHeartRate": 60,
                        "heartRateZones": [
                            {"name": "active", "min": 80, "max": 110, "minutes": 6},
                            {"max": 5},
                        ],
                    }
                }
            ]
        },
        "/1/user/-/body/log/weight/date/2026-04-01/2026-04-02.json": {
            "weight": [{"date": _DAY, "weight": 70.5, "logId": 12, "bmi": 18}]
        },
    }
    oura = {
        "/v2/usercollection/daily_activity": {
            "data": [
                {
                    "day": _DAY,
                    "steps": 20,
                    "equivalent_walking_distance": 50,
                    "total_calories": 80,
                    "medium_activity_time": 181,
                }
            ]
        },
        "/v2/usercollection/sleep": {
            "data": [
                {
                    "id": "session",
                    "day": _DAY,
                    "type": "long_sleep",
                    "bedtime_start": "2026-04-01T23:15:00+02:00",
                    "bedtime_end": "2026-04-02T07:15:00+02:00",
                    "total_sleep_duration": 24960,
                    "time_in_bed": 28800,
                    "deep_sleep_duration": 121,
                    "sleep_phase_5_min": "1124",
                }
            ]
        },
        "/v2/usercollection/heartrate": {
            "data": [{"bpm": 0}, {"bpm": 72}, {"bpm": 52}]
        },
    }

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, payload):
            content = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)

        def do_GET(self):
            target = urlsplit(self.path)
            authority = self.headers.get("Authorization")
            received.append(
                (
                    "GET",
                    target.path,
                    parse_qs(target.query),
                    authority,
                    self.headers.get("Accept-Language"),
                )
            )
            if target.path in fitbit and authority == "Bearer fitbit-new":
                self.reply(200, fitbit[target.path])
            elif target.path in oura and authority in (
                "Bearer oura-start",
                "Bearer oura-new",
            ):
                self.reply(200, oura[target.path])
            else:
                self.reply(401, {"error_description": "private runtime diagnostics"})

        def do_POST(self):
            form = parse_qs(
                self.rfile.read(int(self.headers["Content-Length"])).decode()
            )
            authorization = self.headers.get("Authorization")
            received.append(("POST", self.path, form, authorization, None))
            provider = self.path.split("/")[1]
            if self.path.endswith("/revoke"):
                self.reply(503, {"error_description": "private runtime diagnostics"})
                return
            if form.get("code") == ["malformed"]:
                self.reply(200, {"access_token": "private runtime diagnostics"})
                return
            refresh = form.get("grant_type") == ["refresh_token"]
            self.reply(
                200,
                {
                    "access_token": f"{provider}-" + ("new" if refresh else "start"),
                    "refresh_token": f"{provider}-refresh"
                    + ("-new" if refresh else ""),
                    "expires_in": 30,
                    "scope": "daily sleep",
                    "user_id": "vendor-id",
                },
            )

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", received
        finally:
            server.shutdown()
            worker.join()


async def test_fitbit_pkce_and_single_refresh_under_concurrent_reads(wearable_server):
    url, received = wearable_server
    credentials, pkce = Credentials(), Verifiers()
    bond = FitbitWearable(
        credentials,
        "https://example.test/fitbit",
        client_id="fixture-app",
        client_secret="",
        api_base_url=f"{url}/1",
        token_url=f"{url}/fitbit/token",
        revoke_url=f"{url}/fitbit/revoke",
        code_verifier_store=pkce,
        now=lambda: 500,
        random_bytes=lambda n: bytes(n),
    )
    providers = Wearables(BondRegistry())
    assert providers.get_optional_provider("fitbit") is None
    with pytest.raises(LookupError, match="fitbit"):
        providers.get_provider("fitbit")
    providers.set_provider("fitbit", bond)
    assert providers.get_provider("fitbit") is bond and providers.list_providers() == [
        "fitbit"
    ]
    started = await bond.start_authorize()
    params = parse_qs(urlsplit(started["url"]).query)
    verifier = await pkce.take(started["state"])
    assert len(verifier) == 43 and params["code_challenge_method"] == ["S256"]
    assert params["code_challenge"] == [await sha256_base64_url(verifier)]
    assert params["state"] == [started["state"]]
    await pkce.put("fixture-code", verifier)
    connection = await bond.connect("host-user", "fixture-code")
    assert connection.providerAccountId == "vendor-id" and connection.expiresAt == 30500
    assert "fitbit-start" not in repr(connection) and "fitbit-refresh" not in repr(
        connection
    )
    assert received[0][2]["code_verifier"] == [verifier]
    assert received[0][2]["client_id"] == ["fixture-app"] and received[0][3] is None
    with pytest.raises(ValueError, match="PKCE verifier"):
        await bond.connect("host-user", "fixture-code")
    activity, sleep, heart = await asyncio.gather(
        bond.get_daily_activity("host-user", _DAY),
        bond.get_daily_sleep("host-user", _DAY),
        bond.get_daily_heart_rate("host-user", _DAY),
    )
    assert (
        activity["steps"] == 80
        and activity["distanceMeters"] == 90
        and activity["activeMinutes"] == 12
    )
    assert (
        sleep[0]["timeAsleepMinutes"] == 378
        and sleep[0]["stageSummary"]["awakeMinutes"] == 10
    )
    assert sleep[0]["segments"][0]["end"] == "2026-04-02T00:10:30.000Z"
    assert heart["restingHeartRate"] == 60 and heart["zones"] == [
        {"name": "active", "minBpm": 80, "maxBpm": 110, "minutes": 6}
    ]
    refresh = [
        r
        for r in received
        if r[0] == "POST" and r[2].get("grant_type") == ["refresh_token"]
    ]
    assert len(refresh) == 1 and refresh[0][2]["refresh_token"] == ["fitbit-refresh"]
    assert all(call[4] == "metric" for call in received if call[0] == "GET")
    assert (
        await credentials.read("host-user", "fitbit")
    ).refreshToken == "fitbit-refresh-new"
    weights = await bond.get_weight("host-user", {"start": "2026-04-01", "end": _DAY})
    assert weights == [
        {
            "id": "12",
            "date": _DAY,
            "recordedAt": "2026-04-02T00:00:00Z",
            "weightKg": 70.5,
            "bmi": 18,
        }
    ]
    await bond.disconnect("host-user")
    assert await credentials.read("host-user", "fitbit") is None
    assert received[-1][2]["token"] == ["fitbit-new"]


async def test_oura_basic_auth_refresh_data_and_redacted_errors(wearable_server):
    url, received = wearable_server
    clock = [10]
    credentials = Credentials()
    ring = OuraWearable(
        credentials,
        "https://example.test/oura",
        client_id="oura-id",
        client_secret="oura-fixture",
        api_base_url=f"{url}/v2",
        token_url=f"{url}/oura/token",
        revoke_url=f"{url}/oura/revoke",
        now=lambda: clock[0],
    )
    assert parse_qs(urlsplit(ring.start_authorize()["url"]).query)["scope"] == [
        "daily heartrate personal session"
    ]
    with pytest.raises(VendorError, match="invalid token response") as malformed:
        await ring.connect("host-user", "malformed")
    assert "private runtime" not in str(malformed.value)
    connected = await ring.connect("host-user", "ring-code")
    assert connected.providerAccountId == ""
    assert received[-1][3] == "Basic " + b64encode(b"oura-id:oura-fixture").decode()
    clock[0] = 31000
    assert await ring.get_daily_activity("host-user", _DAY) == {
        "date": _DAY,
        "steps": 20,
        "distanceMeters": 50,
        "caloriesOut": 80,
        "activeMinutes": 3,
    }
    assert received[-2][2]["grant_type"] == ["refresh_token"]
    assert received[-1][2] == {"start_date": [_DAY], "end_date": [_DAY]}
    sleep = (await ring.get_daily_sleep("host-user", _DAY))[0]
    assert (
        sleep["timeInBedMinutes"] == 480
        and sleep["timeAsleepMinutes"] == 416
        and sleep["isMainSleep"]
    )
    assert sleep["stageSummary"] == {"deepMinutes": 2}
    assert sleep["segments"][0] == {
        "stage": "deep",
        "start": "2026-04-01T21:15:00.000Z",
        "end": "2026-04-01T21:25:00.000Z",
        "durationSeconds": 600,
    }
    assert decode_oura_hypnogram("112", "malformed") is None
    assert await ring.get_daily_heart_rate("host-user", _DAY) == {
        "date": _DAY,
        "restingHeartRate": 52,
    }
    assert received[-1][2]["start_datetime"] == [f"{_DAY}T00:00:00+00:00"]
    assert await ring.get_weight("unknown", {"start": _DAY, "end": _DAY}) == []
    await ring.disconnect("host-user")
    assert received[-1][2]["access_token"] == ["oura-new"] and credentials.records == {}


@pytest.mark.parametrize("vendor", ["fitbit", "oura"])
async def test_wearable_contract_matches_original_on_same_receiver(
    vendor, wearable_server, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original Molecule dependencies are required")
    url, received = wearable_server
    clock = [500]
    credentials = Credentials()
    verifiers = Verifiers()
    fitbit = vendor == "fitbit"
    version = "1" if fitbit else "v2"
    config = {
        "clientId": "fixture-app",
        "clientSecret": "" if fitbit else "oura-fixture",
        "redirectUri": f"https://example.test/{vendor}",
        "apiBaseUrl": f"{url}/{version}",
        "tokenUrl": f"{url}/{vendor}/token",
        "revokeUrl": f"{url}/{vendor}/revoke",
    }
    user, code = "fixture-user", "fixture-code"
    reference = await run_original_provider(
        f"bonds/wearable/{vendor}",
        """
        let clock = 500;
        const stored = new Map(), verifiers = new Map();
        const credentialsStore = {
          async read(user, name) { return stored.get(user+':'+name) ?? null; },
          async write(name, row) { stored.set(row.userId+':'+name,row); },
          async remove(user, name) { stored.delete(user+':'+name); }
        };
        const codeVerifierStore = {
          async put(key, value) { verifiers.set(key,value); },
          async take(key) {
            const value = verifiers.get(key) ?? null;
            verifiers.delete(key);
            return value;
          }
        };
        const wearable = provider.createProvider({...data.config,credentialsStore,codeVerifierStore,
          now:()=>clock,randomBytes:size=>new Uint8Array(size)});
        const started = await wearable.startAuthorize();
        if (data.fitbit) await codeVerifierStore.put(data.code, await codeVerifierStore.take(started.state));
        const {providerAccountId, expiresAt, scopes} = await wearable.connect(data.user,data.code);
        if (!data.fitbit) clock = 31000;
        const activity = await wearable.getDailyActivity(data.user,data.day);
        const sleep = await wearable.getDailySleep(data.user,data.day);
        const heart = await wearable.getDailyHeartRate(data.user,data.day);
        const weight = await wearable.getWeight(data.user,{start:'2026-04-01',end:data.day});
        await wearable.disconnect(data.user);
        process.stdout.write(JSON.stringify({started,providerAccountId,expiresAt,scopes,activity,sleep,heart,weight,
          removed: stored.size === 0}));
        """,
        {"config": config, "day": _DAY, "fitbit": fitbit, "user": user, "code": code},
        fixtures=(fixture,),
    )
    original_calls = received[:]
    received.clear()
    common = {
        "client_id": config["clientId"],
        "client_secret": config["clientSecret"],
        "api_base_url": config["apiBaseUrl"],
        "token_url": config["tokenUrl"],
        "revoke_url": config["revokeUrl"],
        "now": lambda: clock[0],
        "random_bytes": bytes,
    }
    if fitbit:
        wearable = FitbitWearable(
            credentials, config["redirectUri"], code_verifier_store=verifiers, **common
        )
        started = await wearable.start_authorize()
        await verifiers.put(code, await verifiers.take(started["state"]))
    else:
        wearable = OuraWearable(credentials, config["redirectUri"], **common)
        started = wearable.start_authorize()
    connection = await wearable.connect(user, code)
    if not fitbit:
        clock[0] = 31000
    activity = await wearable.get_daily_activity(user, _DAY)
    sleep = await wearable.get_daily_sleep(user, _DAY)
    heart = await wearable.get_daily_heart_rate(user, _DAY)
    weight = await wearable.get_weight(user, {"start": "2026-04-01", "end": _DAY})
    await wearable.disconnect(user)

    reference_started = reference.pop("started")
    assert started["state"] == reference_started["state"]
    actual_url, expected_url = (
        urlsplit(started["url"]),
        urlsplit(reference_started["url"]),
    )
    assert actual_url._replace(query="") == expected_url._replace(query="")
    assert parse_qs(actual_url.query) == parse_qs(expected_url.query)
    assert reference == {
        "providerAccountId": connection.providerAccountId,
        "expiresAt": connection.expiresAt,
        "scopes": list(connection.scopes),
        "activity": activity,
        "sleep": sleep,
        "heart": heart,
        "weight": weight,
        "removed": not credentials.records,
    }
    assert received == original_calls


@pytest.mark.parametrize("engine", ["sqlite", "postgresql"])
async def test_managed_wearable_connections_are_encrypted_and_verifiers_are_single_use(
    monkeypatch, engine
):
    if engine == "postgresql":
        if not (url := os.getenv("MOLECULE_TEST_POSTGRESQL_URL")):
            pytest.skip("PostgreSQL service is opt-in")
        from molecule_api.bonds.postgresql import PostgreSQLPool

        database = PostgreSQLPool(url)
    else:
        database = SQLitePool(":memory:")
    monkeypatch.setenv("ENCRYPTION_KEY", "38" * 32)
    monkeypatch.setenv("OAUTH_FITBIT_CLIENT_ID", "managed-fixture-app")
    monkeypatch.setenv("OAUTH_FITBIT_REDIRECT_URI", "https://example.test/fitbit")
    fitbit = ManagedFitbitWearable(database)
    app = from_environment(
        database, (), named_providers={"wearable": {"fitbit": fitbit}}
    )
    async with app.router.lifespan_context(app):
        assert Wearables(app.state.bonds).get_provider("fitbit") is fitbit
        start = await fitbit.start_authorize()
        storage = DatabaseWearableStore(database)
        results = await asyncio.gather(
            *(storage.take(start["state"]) for _ in range(8))
        )
        found = [value for value in results if value is not None]
        assert len(found) == 1 and len(found[0]) == 43
        assert parse_qs(urlsplit(start["url"]).query)["code_challenge"] == [
            await sha256_base64_url(found[0])
        ]
        user_id = str(uuid4())
        connection = UserConnection(
            user_id,
            "account",
            "managed-fixture-access",
            "managed-fixture-refresh",
            200,
            scopes=("daily",),
        )
        await storage.write("fitbit", connection)
        try:
            assert await storage.read(user_id, "fitbit") == connection
            assert await storage.read(user_id, "oura") is None
            raw = await database.query(
                "SELECT payload FROM molecule_wearable_secrets WHERE expires_at IS NULL"
            )
            assert raw.rows and all(
                "managed-fixture" not in row["payload"] for row in raw.rows
            )
            updated = UserConnection(
                user_id, "account", "new-fixture-access", "new-fixture-refresh", 200
            )
            await storage.write("fitbit", updated)
            assert await storage.read(user_id, "fitbit") == updated
        finally:
            await storage.remove(user_id, "fitbit")
        assert await storage.read(user_id, "fitbit") is None
