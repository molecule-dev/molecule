"""Exercise Axiom ingest, analytics, and log mirroring over loopback HTTP."""

import asyncio
import json
import os
import shutil
from dataclasses import dataclass, field
from datetime import UTC, datetime
from io import StringIO
from pathlib import Path
from uuid import uuid4

import pytest
from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry
from molecule_api.bonds.axiom_analytics import AxiomAnalytics
from molecule_api.bonds.axiom_ingest import (
    AxiomIngester,
    AxiomOptions,
    axiom_ingest_url,
    retry_after_seconds,
)
from molecule_api.bonds.axiom_logger import AxiomLogger, split_log_args
from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.logger import Logs
from molecule_api.project import from_environment
from molecule_api.secrets import Secrets


@dataclass
class Receiver:
    token: str = field(repr=False)
    origin: str
    requests: asyncio.Queue = field(repr=False)
    outcomes: asyncio.Queue = field(repr=False)


@pytest.fixture
async def axiom_receiver(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    token = uuid4().hex
    requests = asyncio.Queue()
    outcomes = asyncio.Queue()

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = head[0].split(" ", 2)
            headers = {
                name.lower(): value
                for name, value in (line.split(": ", 1) for line in head[1:] if line)
            }
            body = await reader.readexactly(int(headers["content-length"]))
            requests.put_nowait(
                (
                    method,
                    path,
                    headers.get("authorization") == f"Bearer {token}",
                    headers.get("x-axiom-org-id"),
                    headers.get("content-type"),
                    [json.loads(line) for line in body.splitlines()],
                )
            )
            outcome = (
                outcomes.get_nowait()
                if not outcomes.empty()
                else (200, {}, {"failed": 0})
            )
            if outcome is None:
                await reader.read()
                return
            status, extras, payload = outcome
            encoded = json.dumps(payload).encode()
            extra_headers = "".join(
                f"{key}: {value}\r\n" for key, value in extras.items()
            )
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Length: {len(encoded)}\r\n{extra_headers}Connection: close\r\n\r\n".encode()
                + encoded
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with listener:
        port = listener.sockets[0].getsockname()[1]
        yield Receiver(token, f"http://127.0.0.1:{port}", requests, outcomes)


async def test_core_propagates_provider_failures_and_throttles_telemetry():
    registry = BondRegistry()
    analytics = Analytics(registry)
    analytics.track_bond_failure("email", "send")
    with pytest.raises(LookupError, match="Analytics provider not configured"):
        await analytics.track({"name": "unbonded"})
    await registry.get_analytics().group("team")
    events = []

    class Recorder:
        async def identify(self, user):
            pass

        async def page(self, page):
            pass

        async def track(self, event):
            events.append(event)
            raise RuntimeError("Private failure")

    analytics.set_provider(Recorder())
    with pytest.raises(NotImplementedError, match="does not support group"):
        await analytics.group("team")
    await analytics.flush()
    await analytics.reset()
    with pytest.raises(RuntimeError):
        await analytics.track({"name": "direct error"})
    analytics.track_bond_failure(
        "email", "send", RuntimeError("Private details"), detail="HTTP 503"
    )
    Analytics(registry).track_bond_failure(
        "email", "send", RuntimeError("Private details")
    )
    await asyncio.sleep(0)
    assert events == [
        {"name": "direct error"},
        {
            "name": "bond.failure",
            "properties": {
                "bond": "email",
                "operation": "send",
                "errorName": "RuntimeError",
                "detail": "HTTP 503",
            },
        },
    ]
    analytics.reset_bond_failure_throttle()
    analytics.track_bond_failure(
        "email",
        "send",
        RuntimeError("Private details"),
        public_message="temporary failure",
    )
    await asyncio.sleep(0)
    assert events[-1] == {
        "name": "bond.failure",
        "properties": {
            "bond": "email",
            "operation": "send",
            "errorName": "RuntimeError",
            "message": "temporary failure",
        },
    }

    class CompleteRecorder(Recorder):
        async def group(self, group_id, traits=None):
            events.append(("group", group_id, traits))

        async def reset(self):
            events.append(("reset",))

        async def flush(self):
            events.append(("flush",))

    analytics.set_provider(CompleteRecorder())
    await analytics.group("workspace", {"plan": "demo"})
    await analytics.reset()
    await analytics.flush()
    assert events[-3:] == [
        ("group", "workspace", {"plan": "demo"}),
        ("reset",),
        ("flush",),
    ]


async def test_axiom_analytics_events_credentials_and_retry(axiom_receiver, caplog):
    token, origin = axiom_receiver.token, axiom_receiver.origin
    requests, outcomes = axiom_receiver.requests, axiom_receiver.outcomes
    caplog.set_level("DEBUG", logger="httpx")
    caplog.set_level("DEBUG", logger="httpcore")
    outcomes.put_nowait((429, {"Retry-After": "0"}, {}))
    outcomes.put_nowait(
        (
            200,
            {"X-Private-Diagnostic": token},
            {"failed": 1, "failures": [{"error": token}]},
        )
    )
    provider = AxiomAnalytics(
        AxiomOptions(
            token=token,
            dataset="events/portable",
            org_id="organization",
            edge_url=origin,
            stamp={"region": "test"},
            max_batch_events=3,
            retry_base_ms=1,
        ),
        identity={"service": "api", "env": "integration"},
    )
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"analytics": provider}
    )
    async with app.router.lifespan_context(app):
        analytics = Analytics(app.state.bonds)
        assert Secrets(app.state.bonds).get_secret_definition("AXIOM_TOKEN")
        assert provider.enabled and provider.dataset == "events/portable"
        await analytics.identify(
            {"userId": "user-1", "name": "Sample User", "traits": {"plan": "demo"}}
        )
        await analytics.track(
            {
                "name": "purchase",
                "anonymousId": "visit",
                "timestamp": datetime(2026, 12, 6, tzinfo=UTC),
                "properties": {"api_key": token},
            }
        )
        await analytics.page(
            {"userId": "user-1", "path": "/activity", "properties": {"source": "home"}}
        )
        await analytics.flush()
        await analytics.group("organization", {"active": True})
    method, path, authenticated, organization, content_type, first = (
        requests.get_nowait()
    )
    assert (method, path, authenticated, organization, content_type) == (
        "POST",
        "/v1/ingest/events%2Fportable",
        True,
        "organization",
        "application/x-ndjson",
    )
    assert first == requests.get_nowait()[-1]
    assert [event["kind"] for event in first] == ["identify", "track", "page"]
    assert first[0]["properties"] == {"plan": "demo", "name": "Sample User"}
    assert (
        first[1]["_time"] == "2026-12-06T00:00:00.000Z"
        and first[1]["anonymousId"] == "visit"
    )
    assert first[1]["properties"] == {"api_key": "[redacted]"}
    assert first[2]["properties"] == {"source": "home", "path": "/activity"}
    assert all(
        record["service"] == "api"
        and record["env"] == "integration"
        and record["region"] == "test"
        for record in first
    )
    assert requests.get_nowait()[-1][0]["groupId"] == "organization"
    assert provider.stats() == {"queued": 4, "sent": 3, "dropped": 1, "pending": 0}
    leaked = token in caplog.text
    assert not leaked


async def test_axiom_analytics_wire_format_matches_original_typescript(axiom_receiver):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/analytics/axiom/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip(
            "Node and the original TypeScript Axiom analytics provider are required"
        )

    token, origin = axiom_receiver.token, axiom_receiver.origin
    requests, outcomes = axiom_receiver.requests, axiom_receiver.outcomes
    timestamp = "2026-12-08T00:00:00.000Z"
    identity = {"env": "fixture", "service": "contract", "region": "local"}
    user = {"userId": "example", "name": "", "traits": {"plan": None, "enabled": False}}
    track = {
        "name": "search",
        "anonymousId": "visitor",
        "properties": {"query": "lamp", "category": None},
    }
    page = {
        "name": "Search",
        "path": "/search",
        "properties": {"referrer": "overridden", "entry": None},
    }
    traits = {"active": True, "memberCount": 0, "description": None}

    def queue_responses():
        outcomes.put_nowait((429, {"Retry-After": "0"}, {}))
        outcomes.put_nowait((200, {}, {"failed": 1, "failures": [{"error": token}]}))
        outcomes.put_nowait((403, {}, {"error": token}))

    queue_responses()
    child = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        const [source] = process.argv.slice(1);
        registerHooks({
          resolve(name, context, next) {
            if (name === './ingester.js' && context.parentURL === source) {
              return next(name.slice(0, -3) + '.ts', context);
            }
            return next(name, context);
          },
        });
        const { createProvider } = await import(source);
        const cfg = JSON.parse(readFileSync(0, 'utf8'));
        const warnings = [];
        const provider = createProvider({
          ...cfg.identity, token: cfg.token, dataset: 'events/parity', edgeUrl: cfg.origin,
          orgId: 'fixture-org', stamp: {version: '1'}, maxBatchEvents: 3, retryBaseMs: 1,
          beforeSend: (event) => ({ ...event, _time: cfg.timestamp }),
          warn: (...warning) => warnings.push(warning),
        });
        // The short-lived fixture has no application server to keep Node
        // alive while the provider is waiting on its unreferenced retry timer.
        const keepAlive = setTimeout(() => {}, 10_000);
        try {
          await provider.identify(cfg.user);
          await provider.track({ ...cfg.track, timestamp: new Date(cfg.timestamp) });
          await provider.page(cfg.page);
          await provider.flush();
          await provider.group('organization', cfg.traits);
          await provider.shutdown();
        } finally {
          clearTimeout(keepAlive);
        }
        const safeWarnings = !JSON.stringify(warnings).includes(cfg.token);
        process.stdout.write(JSON.stringify({stats: provider.stats(), safeWarnings}));
        """,
        source.as_uri(),
        env={"NO_PROXY": "127.0.0.1"},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    output, _ = await asyncio.wait_for(
        child.communicate(
            json.dumps(
                {
                    "token": token,
                    "origin": origin,
                    "timestamp": timestamp,
                    "identity": identity,
                    "user": user,
                    "track": track,
                    "page": page,
                    "traits": traits,
                }
            ).encode()
        ),
        15,
    )
    assert child.returncode == 0
    typescript = [await asyncio.wait_for(requests.get(), 2) for _ in range(3)]

    queue_responses()
    warnings = []
    provider = AxiomAnalytics(
        AxiomOptions(
            token=token,
            dataset="events/parity",
            edge_url=origin,
            org_id="fixture-org",
            stamp={"version": "1"},
            max_batch_events=3,
            retry_base_ms=1,
            before_send=lambda event: {**event, "_time": timestamp},
            warn=warnings.append,
        ),
        identity=identity,
    )
    try:
        await provider.identify(user)
        await provider.track({**track, "timestamp": datetime.fromisoformat(timestamp)})
        await provider.page(page)
        await provider.flush()
        await provider.group("organization", traits)
    finally:
        await provider.shutdown()
    native = [await asyncio.wait_for(requests.get(), 2) for _ in range(3)]
    assert native == typescript
    assert native[0] == native[1]
    assert all(request[2] for request in native)
    safe_warnings = all(token not in warning for warning in warnings)
    assert safe_warnings
    assert json.loads(output) == {"stats": provider.stats(), "safeWarnings": True}
    assert provider.stats() == {"queued": 4, "sent": 2, "dropped": 2, "pending": 0}


async def test_axiom_mirrors_sync_logs_with_structure_and_inner_levels(axiom_receiver):
    token, origin, requests = (
        axiom_receiver.token,
        axiom_receiver.origin,
        axiom_receiver.requests,
    )
    stream = StringIO()
    provider = AxiomLogger(
        AxiomOptions(
            token=token, dataset="logs", edge_url=origin, flush_interval_ms=50
        ),
        inner=ConsoleLogger(stream=stream),
        level="warn",
    )
    app = from_environment(SQLitePool(":memory:"), [], providers={"logger": provider})
    async with app.router.lifespan_context(app):
        logs = Logs(app.state.bonds)
        logs.set_level("debug")
        await asyncio.to_thread(logs.debug, "Inner only")
        await asyncio.to_thread(
            logs.error, "Delivery", 42, False, {"password": token}, RuntimeError(token)
        )
        _, _, authenticated, _, _, [event] = await asyncio.wait_for(
            requests.get(), timeout=2
        )
    assert authenticated and event["kind"] == "log" and event["level"] == "error"
    assert event["message"] == "Delivery 42 false"
    assert json.loads(event["fields"]) == {
        "password": "[redacted]",
        "error": {"type": "RuntimeError"},
    }
    assert "Inner only" in stream.getvalue() and token not in stream.getvalue()
    assert requests.empty()


async def test_axiom_logger_wire_format_matches_original_typescript(axiom_receiver):
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/bonds"
    logger_path = source / "logger/axiom/src/provider.ts"
    ingester_path = source / "analytics/axiom/src/ingester.ts"
    if node is None or not logger_path.is_file() or not ingester_path.is_file():
        pytest.skip("Node and the original TypeScript Axiom logger are required")
    token, origin = axiom_receiver.token, axiom_receiver.origin
    timestamp = "2026-12-08T00:00:00Z"
    events = [
        ["Below mirror threshold", 10.0, {"code": "ignored"}],
        ["Request", 10.0, 1e-7, False, {"route": "/example"}, [1, True], None],
        ["Transfer", 1e21, {"method": "POST", "code": 1}, {"code": 2, "region": "EU"}],
    ]
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        const [logger, ingester] = process.argv.slice(1);
        registerHooks({
          resolve(specifier, context, next) {
            if (specifier !== '@molecule/api-analytics-axiom') return next(specifier, context);
            return { shortCircuit: true, url: ingester };
          },
        });
        const { createLogger } = await import(logger);
        const { token, origin, timestamp, events } = JSON.parse(readFileSync(0, 'utf8'));
        for (const fieldsMode of ['json', 'object']) {
          const provider = createLogger({
            token, dataset: 'logs/portable', edgeUrl: origin, orgId: 'fixture-org',
            inner: null, env: 'fixture', service: 'contract', version: '1',
            level: 'warn', fieldsMode, beforeSend: doc => ({...doc, _time: timestamp}),
          });
          provider.info(...events[0]);
          provider.warn(...events[1]);
          provider.error(...events[2]);
          await provider.flush();
          await provider.shutdown();
        }
        """,
        logger_path.as_uri(),
        ingester_path.as_uri(),
        env={"NO_PROXY": "127.0.0.1"},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
    )
    await asyncio.wait_for(
        process.communicate(
            json.dumps(
                {
                    "token": token,
                    "origin": origin,
                    "timestamp": timestamp,
                    "events": events,
                }
            ).encode()
        ),
        10,
    )
    assert process.returncode == 0
    typescript = [
        await asyncio.wait_for(axiom_receiver.requests.get(), 2) for _ in range(2)
    ]

    outputs = []
    for field_mode in ("json", "object"):
        provider = AxiomLogger(
            AxiomOptions(
                token=token,
                dataset="logs/portable",
                edge_url=origin,
                org_id="fixture-org",
                before_send=lambda data: {**data, "_time": timestamp},
            ),
            inner=None,
            identity={"env": "fixture", "service": "contract", "version": "1"},
            level="warn",
            fields_mode=field_mode,
        )
        try:
            provider.info(*events[0])
            provider.warn(*events[1])
            provider.error(*events[2])
            await provider.flush()
            outputs.append(await asyncio.wait_for(axiom_receiver.requests.get(), 2))
        finally:
            await provider.shutdown()
    assert all(output[2] and len(output[-1]) == 2 for output in outputs)
    assert outputs == typescript


async def test_axiom_bounds_and_interrupts_an_active_send(axiom_receiver):
    token, origin = axiom_receiver.token, axiom_receiver.origin
    requests, outcomes = axiom_receiver.requests, axiom_receiver.outcomes
    outcomes.put_nowait(None)
    ingester = AxiomIngester(
        AxiomOptions(
            token=token,
            dataset="events",
            edge_url=origin,
            max_batch_events=1,
            max_batch_bytes=1024,
            max_queue_events=2,
            max_queue_bytes=1400,
            timeout_ms=8000,
            before_send=lambda event: None if event.get("ignore") else event,
        )
    )
    ingester.ingest({"ignore": True})
    ingester.ingest({"i": 1, "data": "x" * 640})
    ingester.ingest({"i": 2, "data": "x" * 640})
    ingester.ingest({"i": 3, "data": "x" * 640})
    ingester.ingest({"data": "x" * 1500})
    assert ingester.stats() == {"queued": 2, "sent": 0, "dropped": 2, "pending": 2}
    await asyncio.wait_for(requests.get(), timeout=2)
    await asyncio.wait_for(ingester.shutdown(deadline_ms=5), timeout=0.5)
    ingester.ingest({"after": "closed"})
    assert ingester.stats() == {"queued": 2, "sent": 0, "dropped": 5, "pending": 0}
    assert requests.empty()


async def test_axiom_unconfigured_and_url_helpers(monkeypatch):
    monkeypatch.delenv("AXIOM_TOKEN", raising=False)
    monkeypatch.delenv("AXIOM_DATASET", raising=False)
    provider = AxiomAnalytics()
    await provider.track({"name": "ignored"})
    await provider.flush()
    await provider.close()
    assert not provider.enabled and provider.dataset is None
    assert provider.stats() == {"queued": 0, "sent": 0, "dropped": 0, "pending": 0}
    assert (
        axiom_ingest_url("sales/q4")
        == "https://api.axiom.co/v1/datasets/sales%2Fq4/ingest"
    )
    assert retry_after_seconds("0.5") == 0.5 and retry_after_seconds("120") == 60
    assert retry_after_seconds("Sun, 06 Nov 1994 08:49:37 GMT") == 0
    assert retry_after_seconds("no delay") is None
    output = StringIO()
    logger = AxiomLogger(inner=ConsoleLogger(stream=output))
    logger.info("Local message", False)
    await logger.flush()
    assert not logger.enabled and "Local message false" in output.getvalue()
    assert logger.stats() == {"queued": 0, "sent": 0, "dropped": 0, "pending": 0}
    await logger.shutdown()


def test_axiom_log_splitting_keeps_error_types_and_protects_private_fields():
    credential = uuid4().hex
    message, fields = split_log_args(
        (RuntimeError(credential), {"accessToken": credential})
    )
    assert message == "RuntimeError"
    assert fields == {"error": {"type": "RuntimeError"}, "accessToken": "[redacted]"}


async def test_axiom_live_when_configured():
    if not os.getenv("AXIOM_TOKEN") or not os.getenv("AXIOM_DATASET"):
        pytest.skip(
            "AXIOM_TOKEN and AXIOM_DATASET are required for live Axiom verification"
        )
    provider = AxiomAnalytics(
        AxiomOptions(max_retries=1), identity={"service": "molecule-python-conformance"}
    )
    try:
        await provider.track(
            {"name": "python.parity.verify", "properties": {"synthetic": True}}
        )
        await provider.flush()
        assert provider.stats()["sent"] == 1
    finally:
        await provider.close()


async def test_axiom_logger_live_when_configured():
    if not os.getenv("AXIOM_TOKEN") or not os.getenv("AXIOM_DATASET"):
        pytest.skip(
            "AXIOM_TOKEN and AXIOM_DATASET are required for live Axiom logger verification"
        )
    provider = AxiomLogger(
        AxiomOptions(max_retries=1),
        inner=None,
        identity={"service": "molecule-python-conformance"},
    )
    try:
        provider.info("Molecule Python logger verification", {"synthetic": True})
        await provider.flush()
        assert provider.stats()["sent"] == 1
    finally:
        await provider.close()
