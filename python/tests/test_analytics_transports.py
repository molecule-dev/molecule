"""Check generic, Mixpanel, and PostHog analytics against local HTTP receivers."""

import asyncio
import base64
import gzip
import json
import os
import shutil
import subprocess
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.analytics import Analytics
from molecule_api.bonds.http_analytics import HttpAnalytics
from molecule_api.bonds.mixpanel_analytics import MixpanelAnalytics, get_client as get_mixpanel_client
from molecule_api.bonds.posthog_analytics import (
    PostHogAnalytics,
    create_client as create_posthog_client,
    get_default_provider as get_default_posthog,
    shutdown as shutdown_posthog,
)
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.http import ApiError
from molecule_api.project import from_environment


@dataclass
class Receiver:
    origin: str
    port: int
    token: str = field(repr=False)
    events: asyncio.Queue = field(repr=False)
    statuses: asyncio.Queue = field(repr=False)


@pytest.fixture
async def receiver(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    token = uuid4().hex
    events = asyncio.Queue()
    statuses = asyncio.Queue()

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, uri, _ = head[0].split(" ", 2)
            url = urlsplit(uri)
            headers = dict(line.split(": ", 1) for line in head[1:] if line)
            default_reply = b"1"
            if method == "GET":
                query = parse_qs(url.query)
                content = json.loads(base64.b64decode(query["data"][0]))
                credentials = (
                    content["properties"].pop("token", None)
                    if url.path == "/track"
                    else content.pop("$token", None)
                )
                authenticated = (
                    credentials == token
                    and query["ip"] == ["0"]
                    and query["verbose"] == ["0"]
                )
            else:
                content_length = next(
                    value
                    for name, value in headers.items()
                    if name.lower() == "content-length"
                )
                body = await reader.readexactly(int(content_length))
                if any(
                    name.lower() == "content-encoding" and value.lower() == "gzip"
                    for name, value in headers.items()
                ):
                    body = gzip.decompress(body)
                content = json.loads(body)
                if url.path == "/i/v1/analytics/events":
                    authenticated = any(
                        key.lower() == "authorization" and value == f"Bearer {token}"
                        for key, value in headers.items()
                    )
                    default_reply = b'{"results":{}}'
                else:
                    authenticated = content.pop("api_key", None) == token
            events.put_nowait((method, url.path, authenticated, content))
            status, body = (
                statuses.get_nowait() if not statuses.empty() else (200, default_reply)
            )
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Length: {len(body)}\r\nX-Private-Diagnostic: {token}\r\nConnection: close\r\n\r\n".encode()
                + body
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with listener:
        port = listener.sockets[0].getsockname()[1]
        yield Receiver(f"http://127.0.0.1:{port}", port, token, events, statuses)


def test_mixpanel_legacy_client_is_lazy_and_reports_missing_configuration(monkeypatch):
    mixpanel = pytest.importorskip("mixpanel")
    get_mixpanel_client.cache_clear()
    try:
        monkeypatch.delenv("MIXPANEL_TOKEN", raising=False)
        with pytest.raises(ApiError) as missing:
            get_mixpanel_client()
        assert missing.value.key == "config.notConfigured" and missing.value.status == 503
        monkeypatch.setenv("MIXPANEL_TOKEN", uuid4().hex)
        client = get_mixpanel_client()
        assert isinstance(client, mixpanel.Mixpanel)
        assert get_mixpanel_client() is client
    finally:
        get_mixpanel_client.cache_clear()


async def test_posthog_legacy_client_and_shared_shutdown(receiver, monkeypatch):
    posthog = pytest.importorskip("posthog")
    monkeypatch.setenv("POSTHOG_API_KEY", receiver.token)
    monkeypatch.setenv("POSTHOG_HOST", receiver.origin)
    assert receiver.events.empty()
    await shutdown_posthog()
    shared = get_default_posthog()
    assert get_default_posthog() is shared
    try:
        await shared.track({"name": "shared pending", "userId": "fixture"})
        assert receiver.events.empty()
        await shutdown_posthog()
        method, path, authorized, wire = await asyncio.wait_for(receiver.events.get(), 2)
        assert (method, path, authorized) == ("POST", "/batch/", True)
        assert wire["batch"][0]["event"] == "shared pending"

        raw = create_posthog_client()
        assert isinstance(raw, posthog.Posthog)
        try:
            raw.capture("original sdk", distinct_id="fixture")
            await asyncio.wait_for(asyncio.to_thread(raw.flush), 5)
            raw_method, raw_path, authenticated, payload = receiver.events.get_nowait()
            assert (raw_method, raw_path, authenticated) == ("POST", "/i/v1/analytics/events", True)
            assert payload["batch"][0]["event"] == "original sdk"
        finally:
            await asyncio.to_thread(raw.shutdown)
        await shutdown_posthog()
        assert receiver.events.empty()
    finally:
        await shutdown_posthog()


async def test_http_analytics_wire_optional_configuration_and_failure_observer(
    receiver, caplog
):
    caplog.set_level("DEBUG", logger="httpcore")
    errors = []

    def observe(error):
        errors.append(str(error))
        raise RuntimeError("Private observer failure")

    client = HttpAnalytics(
        receiver.origin + "/collect", source="parity", on_error=observe
    )
    disabled = HttpAnalytics("")
    try:
        await disabled.track({"name": "disabled"})
        assert receiver.events.empty()
        await client.identify(
            {"userId": "user-1", "traits": {"accessToken": receiver.token}}
        )
        await client.track(
            {"name": "conversion", "timestamp": datetime(2026, 12, 6, tzinfo=UTC)}
        )
        await client.page({"userId": "user-1", "path": "/activity"})
        receiver.statuses.put_nowait((503, receiver.token.encode()))
        await client.group("team", {"active": True})
    finally:
        await client.close()
        await disabled.close()
    records = [receiver.events.get_nowait() for _ in range(4)]
    assert all(verb == "POST" and path == "/collect" for verb, path, _, _ in records)
    events = [entry[-1] for entry in records]
    assert [entry["kind"] for entry in events] == ["identify", "track", "page", "group"]
    assert all(
        entry["source"] == "parity" and entry["sentAt"].endswith("Z")
        for entry in events
    )
    assert events[0]["event"] == {
        "userId": "user-1",
        "traits": {"accessToken": "[redacted]"},
    }
    assert events[1]["event"]["timestamp"] == "2026-12-06T00:00:00.000Z"
    assert events[2]["event"]["path"] == "/activity"
    assert events[3]["event"] == {"groupId": "team", "traits": {"active": True}}
    assert errors == ["analytics endpoint responded 503"]
    leaked = receiver.token in caplog.text
    assert not leaked


async def test_http_analytics_payloads_and_observer_match_original_typescript(receiver):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/analytics/http/src/index.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original HTTP analytics provider are required")
    url = receiver.origin + "/collect"
    receiver.statuses.put_nowait((200, b"OK"))
    receiver.statuses.put_nowait((200, b"OK"))
    receiver.statuses.put_nowait((200, b"OK"))
    receiver.statuses.put_nowait((503, b"Unavailable"))
    expected = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { registerHooks } from 'node:module';
        registerHooks({ resolve(name, context, next) {
          return name === './browser-guard.js' ? next('data:text/javascript,export{}', context)
            : next(name, context);
        }});
        const { createHttpAnalyticsProvider } = await import(process.argv[1]);
        const errors = [];
        const client = createHttpAnalyticsProvider({ url: process.argv[2], source: 'oracle',
          onError: error => errors.push(error.message) });
        await client.identify({ userId: 'member' });
        await client.track({ name: 'converted', timestamp: new Date('2026-12-06T00:00:00Z') });
        await client.page({ path: '/report' });
        await client.group('workspace');
        console.log(JSON.stringify(errors));
        """,
            source.as_uri(),
            url,
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    originals = [receiver.events.get_nowait()[-1] for _ in range(4)]
    errors = []
    client = HttpAnalytics(
        url, source="oracle", on_error=lambda error: errors.append(str(error))
    )
    receiver.statuses.put_nowait((200, b"OK"))
    receiver.statuses.put_nowait((200, b"OK"))
    receiver.statuses.put_nowait((200, b"OK"))
    receiver.statuses.put_nowait((503, b"Unavailable"))
    try:
        await client.identify({"userId": "member"})
        await client.track(
            {"name": "converted", "timestamp": datetime(2026, 12, 6, tzinfo=UTC)}
        )
        await client.page({"path": "/report"})
        await client.group("workspace")
    finally:
        await client.close()
    actual = [receiver.events.get_nowait()[-1] for _ in range(4)]
    for left, right in zip(originals, actual, strict=True):
        assert left.pop("sentAt").endswith("Z") and right.pop("sentAt").endswith("Z")
    assert actual == originals
    assert errors == json.loads(expected.stdout)


async def test_mixpanel_wire_profile_modifiers_and_rejection(receiver, caplog):
    caplog.set_level("DEBUG", logger="httpcore")
    client = MixpanelAnalytics(
        receiver.token,
        host=f"127.0.0.1:{receiver.port}",
        protocol="http",
        group_type="workspace",
        debug=True,
    )
    try:
        await client.track(
            {
                "name": "purchase",
                "anonymousId": "visit",
                "timestamp": datetime(2026, 12, 6, tzinfo=UTC),
                "properties": {"amount": 4},
            }
        )
        await client.identify(
            {
                "userId": "user-1",
                "email": "u@example.test",
                "traits": {"$ignore_time": True, "plan": "demo"},
            }
        )
        await client.page({"userId": "user-1", "path": "/help"})
        await client.group("team-1", {"plan": "demo"})
        await client.flush()
        receiver.statuses.put_nowait((200, receiver.token.encode()))
        with pytest.raises(RuntimeError, match="Mixpanel Server Error"):
            await client.track({"name": "rejected"})
    finally:
        await client.close()
    requests = [receiver.events.get_nowait() for _ in range(5)]
    assert [path for _, path, _, _ in requests] == [
        "/track",
        "/engage",
        "/track",
        "/groups",
        "/track",
    ]
    assert all(verb == "GET" and auth for verb, _, auth, _ in requests)
    track, person, page, group, _ = [entry[-1] for entry in requests]
    assert track == {
        "event": "purchase",
        "properties": {"distinct_id": "visit", "time": 1796515200, "amount": 4},
    }
    assert person == {
        "$distinct_id": "user-1",
        "$set": {"$email": "u@example.test", "plan": "demo"},
        "$ignore_time": True,
    }
    assert page == {
        "event": "Page View",
        "properties": {"distinct_id": "user-1", "page_path": "/help"},
    }
    assert group == {
        "$group_key": "workspace",
        "$group_id": "team-1",
        "$set": {"plan": "demo"},
    }
    leaked = receiver.token in caplog.text
    assert not leaked


async def test_mixpanel_messages_match_original_provider_and_sdk(receiver):
    node = shutil.which("node")
    dependencies = os.getenv("MOLECULE_TEST_MIXPANEL_JS_DIR")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/analytics/mixpanel/src/provider.ts"
    )
    if node is None or not dependencies or not source.is_file():
        pytest.skip("Node and the pinned Mixpanel SDK are required")
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { pathToFileURL } from 'node:url';
        const parentURL = pathToFileURL(process.argv[2] + '/package.json').href;
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === 'mixpanel') return next(specifier, { ...context, parentURL });
          if (specifier === './secrets.js' && context.parentURL === process.argv[1]) {
            return next('./secrets.ts', context);
          }
          if (specifier === '@molecule/api-secrets') return next(
            'data:text/javascript,export const configNotConfiguredError = () => new Error("MIXPANEL_TOKEN"); export const registerSecrets = () => {};', context);
          return next(specifier, context);
        } });
        const { host, token } = JSON.parse(readFileSync(0, 'utf8'));
        const { createProvider } = await import(process.argv[1]);
        const provider = createProvider({ host, token, protocol: 'http', groupType: 'workspace' });
        await provider.track({ name: 'purchase', userId: null, anonymousId: 'visit',
          timestamp: new Date('2026-12-06T00:00:00.987Z'), properties: { amount: 4 } });
        await provider.identify({ userId: 'member', email: 'test@example.test',
          traits: { plan: 'demo', $ignore_time: true, ip: '192.0.2.1' } });
        await provider.page({ userId: null, anonymousId: 'visit', name: 'Help', category: 'Support',
          url: 'https://example.test/help', path: '/help',
          properties: { route: 'docs', time: new Date('2026-12-06T00:00:01.234Z') } });
        await provider.group('team', { status: 'trial' });
        await provider.flush();
        """,
        source.as_uri(),
        dependencies,
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    host = f"127.0.0.1:{receiver.port}"
    await asyncio.wait_for(
        process.communicate(
            json.dumps({"host": host, "token": receiver.token}).encode()
        ),
        15,
    )
    assert process.returncode == 0, "The TypeScript Mixpanel fixture did not finish"
    expected = [receiver.events.get_nowait() for _ in range(4)]
    for _, path, _, content in expected:
        if path == "/track":
            properties = content["properties"]
            assert properties.pop("mp_lib") == "node"
            assert properties.pop("$lib_version") == "0.23.0"
    client = MixpanelAnalytics(
        receiver.token, host=host, protocol="http", group_type="workspace"
    )
    try:
        await client.track(
            {
                "name": "purchase",
                "userId": None,
                "anonymousId": "visit",
                "timestamp": datetime(2026, 12, 6, 0, 0, 0, 987000, tzinfo=UTC),
                "properties": {"amount": 4},
            }
        )
        await client.identify(
            {
                "userId": "member",
                "email": "test@example.test",
                "traits": {"plan": "demo", "$ignore_time": True, "ip": "192.0.2.1"},
            }
        )
        await client.page(
            {
                "userId": None,
                "anonymousId": "visit",
                "name": "Help",
                "category": "Support",
                "url": "https://example.test/help",
                "path": "/help",
                "properties": {
                    "route": "docs",
                    "time": datetime(2026, 12, 6, 0, 0, 1, 234000, tzinfo=UTC),
                },
            }
        )
        await client.group("team", {"status": "trial"})
        await client.flush()
    finally:
        await client.close()
    received = [receiver.events.get_nowait() for _ in range(4)]
    assert all(authenticated for _, _, authenticated, _ in received)
    assert received == expected


async def test_posthog_batches_and_keeps_stable_events_across_retry(receiver):
    client = PostHogAnalytics(
        receiver.token,
        host=receiver.origin,
        group_type="workspace",
        fetch_retry_delay_ms=1,
    )
    app = from_environment(SQLitePool(":memory:"), [], providers={"analytics": client})
    async with app.router.lifespan_context(app):
        analytics = Analytics(app.state.bonds)
        await analytics.track(
            {"name": "purchase", "userId": "user-1", "properties": {"amount": 9}}
        )
        await analytics.identify(
            {"userId": "user-1", "name": "User", "traits": {"api_key": receiver.token}}
        )
        await analytics.page({"path": "/landing"})
        await analytics.group("team-1", {"plan": "demo"})
        assert receiver.events.empty()
        receiver.statuses.put_nowait((503, b"{}"))
        await analytics.flush()
        await analytics.reset()
        await analytics.track({"name": "shutdown", "anonymousId": "visit"})
    first, second, last = [receiver.events.get_nowait() for _ in range(3)]
    assert all(
        request[:3] == ("POST", "/batch/", True) for request in [first, second, last]
    )
    assert first[3] == second[3]
    assert first[3]["sent_at"].endswith("Z")
    track, person, page, group = first[3]["batch"]
    assert track["event"] == "purchase" and track["properties"]["amount"] == 9
    assert person["event"] == "$identify" and person["properties"]["$set"] == {
        "name": "User",
        "api_key": "[redacted]",
    }
    assert (
        page["event"] == "$pageview"
        and page["distinct_id"] == "anonymous"
        and page["properties"]["$pathname"] == "/landing"
    )
    assert (
        group["distinct_id"] == "$workspace_team-1"
        and group["properties"]["$group_key"] == "team-1"
    )
    assert all(
        event["properties"]["$geoip_disable"] and event["uuid"]
        for event in first[3]["batch"]
    )
    assert last[3]["batch"][0]["distinct_id"] == "visit"


async def test_posthog_splits_rejected_batches_and_discards_permanent_failures(receiver):
    client = PostHogAnalytics(receiver.token, host=receiver.origin, fetch_retry_delay_ms=1)
    try:
        receiver.statuses.put_nowait((413, b"{}"))
        for event in ("one", "two", "three"):
            await client.track({"name": event})
        await client.flush()
        rejected, *delivered = [receiver.events.get_nowait()[3] for _ in range(4)]
        assert [item["batch"][0] for item in delivered] == rejected["batch"]

        receiver.statuses.put_nowait((403, b"{}"))
        await client.track({"name": "invalid"})
        with pytest.raises(RuntimeError, match="HTTP 403"):
            await client.flush()
        assert receiver.events.get_nowait()[3]["batch"][0]["event"] == "invalid"
        await client.flush()
        assert receiver.events.empty()
    finally:
        await client.close()


async def test_posthog_batches_match_original_provider_and_sdk(receiver):
    node = shutil.which("node")
    dependencies = os.getenv("MOLECULE_TEST_POSTHOG_JS_DIR")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/analytics/posthog/src/provider.ts"
    )
    if node is None or not dependencies or not source.is_file():
        pytest.skip("Node and the pinned PostHog SDK are required")
    def queue_transient_and_oversized():
        receiver.statuses.put_nowait((503, b"{}"))
        receiver.statuses.put_nowait((413, b"{}"))

    def delivered():
        requests = [receiver.events.get_nowait() for _ in range(4)]
        assert all(request[:3] == ("POST", "/batch/", True) for request in requests)
        initial, retry, left, right = [request[3] for request in requests]
        assert initial == retry
        assert len(left["batch"]) == len(right["batch"]) == 2
        assert initial["batch"] == [*left["batch"], *right["batch"]]
        assert all(
            datetime.fromisoformat(request[3]["sent_at"]).tzinfo is not None
            for request in requests
        )
        return initial["batch"]

    queue_transient_and_oversized()
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { pathToFileURL } from 'node:url';
        const parentURL = pathToFileURL(process.argv[2] + '/package.json').href;
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === 'posthog-node') return next(specifier, { ...context, parentURL });
          if (specifier === './secrets.js' && context.parentURL === process.argv[1]) {
            return next('./secrets.ts', context);
          }
          if (specifier === '@molecule/api-secrets') return next(
            'data:text/javascript,export const configNotConfiguredError = () => new Error("POSTHOG_API_KEY"); export const registerSecrets = () => {};', context);
          return next(specifier, context);
        } });
        const { host, token } = JSON.parse(readFileSync(0, 'utf8'));
        const { createProvider } = await import(process.argv[1]);
        const provider = createProvider({ host, apiKey: token, groupType: 'workspace', flushAt: 20, flushInterval: 0 });
        await provider.track({ name: 'purchase', userId: null, anonymousId: 'visit',
          timestamp: new Date('2026-12-06T00:00:00.987Z'), properties: { amount: 4 } });
        await provider.identify({ userId: 'member', email: 'test@example.test',
          traits: { plan: 'demo', $set_once: { signup: 'demo' }, $anon_distinct_id: 'visit' } });
        await provider.page({ userId: null, anonymousId: null, name: 'Help', path: '/help' });
        await provider.group('team', { status: 'trial' });
        await provider.reset();
        await provider.flush();
        """,
        source.as_uri(),
        dependencies,
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    await asyncio.wait_for(
        process.communicate(
            json.dumps({"host": receiver.origin, "token": receiver.token}).encode()
        ),
        15,
    )
    assert process.returncode == 0, "The TypeScript PostHog fixture did not finish"
    expected = delivered()
    queue_transient_and_oversized()
    client = PostHogAnalytics(
        receiver.token,
        host=receiver.origin,
        group_type="workspace",
        flush_interval_ms=0,
        fetch_retry_delay_ms=1,
    )
    try:
        await client.track(
            {
                "name": "purchase",
                "userId": None,
                "anonymousId": "visit",
                "timestamp": datetime(2026, 12, 6, 0, 0, 0, 987000, tzinfo=UTC),
                "properties": {"amount": 4},
            }
        )
        await client.identify(
            {
                "userId": "member",
                "email": "test@example.test",
                "traits": {
                    "plan": "demo",
                    "$set_once": {"signup": "demo"},
                    "$anon_distinct_id": "visit",
                },
            }
        )
        await client.page(
            {"userId": None, "anonymousId": None, "name": "Help", "path": "/help"}
        )
        await client.group("team", {"status": "trial"})
        await client.reset()
        await client.flush()
    finally:
        await client.close()
    received = delivered()
    for events, library in ((expected, "posthog-node"), (received, "molecule-python")):
        for event in events:
            assert event.pop("uuid")
            if event["event"] != "purchase":
                assert datetime.fromisoformat(event.pop("timestamp")).tzinfo is not None
            assert event["properties"].pop("$lib") == library
            if library == "posthog-node":
                assert event["properties"].pop("$lib_version") == "5.57.1"
    assert received == expected


@pytest.mark.parametrize("threshold, interval", [(1, 0), (20, 50)])
async def test_posthog_background_delivers_at_threshold_or_interval(
    receiver, threshold, interval
):
    client = PostHogAnalytics(
        receiver.token,
        host=receiver.origin,
        flush_at=threshold,
        flush_interval_ms=interval,
    )
    try:
        await client.track({"name": "background"})
        _, _, authenticated, batch = await asyncio.wait_for(
            receiver.events.get(), timeout=2
        )
        assert authenticated and batch["batch"][0]["event"] == "background"
    finally:
        await client.close()


async def test_unconfigured_vendor_analytics_are_safe(receiver, caplog):
    for client in (MixpanelAnalytics(""), PostHogAnalytics("", host=receiver.origin)):
        await client.track({"name": "disabled"})
        await client.flush()
        await client.close()
    assert receiver.events.empty()
    assert (
        caplog.text.count("MIXPANEL_TOKEN") == 1
        and caplog.text.count("POSTHOG_API_KEY") == 1
    )


@pytest.mark.parametrize(
    "key, factory",
    [("MIXPANEL_TOKEN", MixpanelAnalytics), ("POSTHOG_API_KEY", PostHogAnalytics)],
)
async def test_vendor_analytics_live_when_configured(key, factory):
    if not os.getenv(key):
        pytest.skip(f"{key} is required for live analytics verification")
    client = factory()
    try:
        await client.track(
            {
                "name": "python.parity.verify",
                "userId": "molecule-python-conformance",
                "properties": {"synthetic": True},
            }
        )
        await client.flush()
    finally:
        await client.close()
