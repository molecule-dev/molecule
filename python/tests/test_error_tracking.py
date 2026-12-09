"""Verify optional error tracking and the Sentry envelope wire contract."""

import asyncio
import gzip
import json
import os
from dataclasses import dataclass, field
from io import StringIO
from uuid import UUID, uuid4
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import Response

from molecule_api.bond import BondRegistry
from molecule_api.bonds.console_error_tracking import ConsoleErrorTracking
from molecule_api.bonds.pino_logger import PinoLogger
from molecule_api.bonds.sentry_error_tracking import SentryErrorTracking
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.error_tracking import ErrorTracking
from molecule_api.project import from_environment
from molecule_api.secrets import Secrets


async def test_error_tracking_missing_or_broken_provider_is_best_effort(caplog):
    failure = uuid4().hex

    class Broken:
        def capture_exception(self, error, context):
            raise RuntimeError(failure)

        def capture_message(self, message, level, context):
            raise RuntimeError(failure)

        def set_user(self, user):
            raise RuntimeError(failure)

        async def flush(self, timeout_ms):
            raise RuntimeError(failure)

    tracker = ErrorTracking(BondRegistry())
    assert not tracker.has_provider() and tracker.get_optional_provider() is None
    assert tracker.capture_exception(ValueError()) is None
    assert tracker.capture_message("optional") is None
    tracker.set_user({"id": "example"})
    assert await tracker.flush()
    provider = Broken()
    tracker.set_provider(provider)
    assert tracker.has_provider() and tracker.get_provider() is provider
    assert tracker.capture_exception(ValueError()) is None
    assert tracker.capture_message("optional") is None
    tracker.set_user(None)
    assert not await tracker.flush()
    assert caplog.text.count("RuntimeError") == 4
    leaked = failure in caplog.text
    assert not leaked


async def test_console_error_scope_bonded_logger_and_asgi_redaction():
    buffer = StringIO()
    secret = uuid4().hex
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        providers={
            "logger": PinoLogger(destination=buffer),
            "error-tracking": ConsoleErrorTracking(),
        },
    )

    @app.get("/failure/{item}")
    async def failure(item: str):
        raise ValueError(f"Private diagnostic {item}")

    tracker = ErrorTracking(app.state.bonds)

    async def capture(user_id):
        tracker.set_user({"id": user_id})
        await asyncio.sleep(0)
        return tracker.capture_message(
            "Recorded warning",
            "warning",
            {
                "request": {
                    "url": f"https://example.test/events?token={secret}",
                    "headers": {"Authorization": secret, "X-Api-Key": secret},
                },
            },
        )

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        ids = await asyncio.gather(capture("first"), capture("second"))
        response = await client.get(f"/failure/{secret}")
        assert await tracker.flush()
    records = [json.loads(line) for line in buffer.getvalue().splitlines()]
    assert response.status_code == 500
    assert {records[0]["user"]["id"], records[1]["user"]["id"]} == {"first", "second"}
    assert {record["eventId"] for record in records[:2]} == set(ids)
    assert all(UUID(item) for item in ids)
    assert records[0]["level"] == 40
    assert records[0]["request"] == {
        "url": "https://example.test/events",
        "headers": {"Authorization": "[redacted]", "X-Api-Key": "[redacted]"},
    }
    assert records[2]["request"] == {"method": "GET", "url": "/failure/{item}"}
    assert records[2]["error"] == {"type": "ValueError"}
    assert records[3]["errorType"] == "ValueError"
    leaked = secret in buffer.getvalue()
    assert not leaked


@dataclass
class Receiver:
    dsn: str = field(repr=False)
    token: str = field(repr=False)
    events: asyncio.Queue = field(repr=False)
    statuses: asyncio.Queue = field(repr=False)


@pytest.fixture
async def sentry_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "parity")
    monkeypatch.setenv("SENTRY_RELEASE", "test-release")
    token, events, statuses = uuid4().hex, asyncio.Queue(), asyncio.Queue()

    async def accept(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = {
                name.lower(): value
                for name, value in (line.split(": ", 1) for line in lines[1:] if line)
            }
            if "content-length" in headers:
                payload = await reader.readexactly(int(headers["content-length"]))
            else:
                chunks = []
                while size := int((await reader.readline()).strip(), 16):
                    chunks.append(await reader.readexactly(size))
                    await reader.readexactly(2)
                payload = b"".join(chunks)
            if headers.get("content-encoding") == "gzip":
                payload = gzip.decompress(payload)
            envelope, item, event = payload.splitlines()
            target = urlsplit(path)
            parsed_envelope = json.loads(envelope)
            dsn = parsed_envelope.pop("dsn", "")
            authenticated = (
                f"sentry_key={token}" in headers.get("x-sentry-auth", "")
                or parse_qs(target.query).get("sentry_key") == [token]
                or urlsplit(dsn).username == token
            )
            events.put_nowait(
                (
                    method,
                    target.path,
                    authenticated,
                    headers.get("content-type", "application/x-sentry-envelope"),
                    parsed_envelope,
                    json.loads(item),
                    json.loads(event),
                    len(event),
                )
            )
            status = statuses.get_nowait() if not statuses.empty() else 200
            if status is None:
                await reader.read()
                return
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Length: 0\r\nX-Private-Diagnostic: {token}\r\nConnection: close\r\n\r\n".encode()
            )
            await writer.drain()
        except asyncio.IncompleteReadError:
            # The sender can cancel after opening the connection and before writing.
            return
        finally:
            writer.close()
            await writer.wait_closed()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with listener:
        port = listener.sockets[0].getsockname()[1]
        yield Receiver(
            f"http://{token}@127.0.0.1:{port}/sentry/42", token, events, statuses
        )


async def test_sentry_envelopes_auth_scope_and_shutdown(sentry_stub, caplog):
    caplog.set_level("DEBUG", logger="httpcore")
    provider = SentryErrorTracking(sentry_stub.dsn)
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"error-tracking": provider}
    )
    async with app.router.lifespan_context(app):
        assert Secrets(app.state.bonds).get_secret_definition("SENTRY_DSN")
        tracker = ErrorTracking(app.state.bonds)
        tracker.set_user({"id": "member", "ipAddress": "192.0.2.1"})
        sentry_stub.statuses.put_nowait(503)
        rejected = await asyncio.to_thread(
            tracker.capture_message, "Health observation", "warning"
        )
        assert not await tracker.flush()
        try:
            raise RuntimeError(sentry_stub.token)
        except RuntimeError as error:
            recorded = tracker.capture_exception(
                error,
                {
                    "tags": {"source": "parity"},
                    "extra": {"authorization": sentry_stub.token},
                    "request": {
                        "method": "GET",
                        "url": f"/resource?token={sentry_stub.token}",
                    },
                },
            )
    requests = [sentry_stub.events.get_nowait() for _ in range(2)]
    for (method, path, auth, kind, envelope, item, event, length), event_id in zip(
        requests, [rejected, recorded], strict=True
    ):
        assert (method, path, auth, kind) == (
            "POST",
            "/sentry/api/42/envelope/",
            True,
            "application/x-sentry-envelope",
        )
        assert item == {"type": "event", "length": length}
        assert event["event_id"] == envelope["event_id"] == event_id
        assert event["environment"] == "parity" and event["release"] == "test-release"
        assert event["user"] == {"id": "member", "ip_address": "192.0.2.1"}
    message, error = (request[-2] for request in requests)
    assert message["message"] == "Health observation" and message["level"] == "warning"
    assert error["tags"] == {"source": "parity"}
    assert error["extra"] == {
        "authorization": "[redacted]",
        "request": {"method": "GET", "url": "/resource"},
    }
    [details] = error["exception"]["values"]
    assert details["type"] == "RuntimeError" and details["value"] == "RuntimeError"
    assert (
        details["stacktrace"]["frames"][-1]["function"]
        == "test_sentry_envelopes_auth_scope_and_shutdown"
    )
    leaked = sentry_stub.token in caplog.text
    assert not leaked


async def test_sentry_unconfigured_and_bounded_flush(sentry_stub):
    disabled = SentryErrorTracking("")
    assert disabled.capture_message("optional") is None and await disabled.flush()
    await disabled.close()
    provider = SentryErrorTracking(sentry_stub.dsn)
    sentry_stub.statuses.put_nowait(None)
    assert await asyncio.to_thread(
        provider.capture_message, "Will be retried on shutdown"
    )
    flush = asyncio.create_task(provider.flush(500))
    first = (await asyncio.wait_for(sentry_stub.events.get(), timeout=1))[-2]
    assert not await asyncio.wait_for(flush, timeout=1)
    await provider.close()
    second = (await asyncio.wait_for(sentry_stub.events.get(), timeout=1))[-2]
    assert first["event_id"] == second["event_id"]


async def test_sentry_traces_link_events_and_keep_route_values_private(
    sentry_stub, monkeypatch
):
    monkeypatch.setenv("SENTRY_TRACES_SAMPLE_RATE", "1")
    provider = SentryErrorTracking(sentry_stub.dsn)
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"error-tracking": provider}
    )
    tracker = ErrorTracking(app.state.bonds)

    @app.get("/trace/{item}")
    async def trace_route(item: str):
        tracker.capture_message("A known operation")
        return Response(status_code=201)

    trace_id, span = "1" * 32, "2" * 16
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        first = await client.get(
            f"/trace/{sentry_stub.token}?access_token={sentry_stub.token}",
            headers={"sentry-trace": f"{trace_id}-{span}-1"},
        )
        assert first.status_code == 201
        assert (
            await client.get(
                "/trace/unsampled", headers={"sentry-trace": f"{trace_id}-{span}-0"}
            )
        ).status_code == 201
        assert await tracker.flush()

    first_event, transaction, second_event = [
        sentry_stub.events.get_nowait() for _ in range(3)
    ]
    assert sentry_stub.events.empty()
    assert [item[-3]["type"] for item in (first_event, transaction, second_event)] == [
        "event",
        "transaction",
        "event",
    ]
    assert "contexts" not in second_event[-2]
    event_trace = first_event[-2]["contexts"]["trace"]
    recorded = transaction[-2]
    assert recorded["contexts"]["trace"] == {**event_trace, "status": "ok"}
    assert event_trace["trace_id"] == trace_id and event_trace["parent_span_id"] == span
    assert recorded["transaction"] == "GET /trace/{item}"
    assert recorded["start_timestamp"] <= recorded["timestamp"]
    assert recorded["tags"] == {"http.status_code": "201"}
    if sentry_stub.token in json.dumps(recorded):
        raise AssertionError("Sentry tracing exposed a request credential")


async def test_sentry_live_when_configured():
    if not os.getenv("SENTRY_DSN"):
        pytest.skip("SENTRY_DSN is required for live Sentry verification")
    provider = SentryErrorTracking()
    try:
        assert provider.capture_message(
            "Molecule Python parity verification", context={"tags": {"synthetic": True}}
        )
        assert await provider.flush(5000)
    finally:
        await provider.close()


async def test_sentry_events_and_transactions_match_original_sdk(
    sentry_stub, monkeypatch, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_SENTRY_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Sentry Node SDK fixture is required")
    original = await run_original_provider(
        "bonds/error-tracking/sentry",
        """
        process.env.SENTRY_ENVIRONMENT = 'parity';
        process.env.SENTRY_DSN = data.dsn;
        process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
        const Sentry = await import('@sentry/node');
        provider.provider.setUser({id:'fixture-user'});
        let eventId;
        Sentry.startSpan({name:'GET /trace/{item}',op:'http.server',forceTransaction:true}, () => {
          eventId = provider.provider.captureMessage('Fixture operation','warning',{tags:{source:'route'}});
        });
        const flushed = await provider.provider.flush(5000);
        await Sentry.close(300);
        console.log(JSON.stringify({flushed,eventId}));
        """,
        {"dsn": sentry_stub.dsn},
        fixtures=(fixture,),
    )
    assert original["flushed"] and len(original["eventId"]) == 32

    def captured():
        packets = [sentry_stub.events.get_nowait() for _ in range(2)]
        result = {}
        for method, path, authenticated, _, _, item, event, _ in packets:
            assert (method, path, authenticated) == (
                "POST",
                "/sentry/api/42/envelope/",
                True,
            )
            result[item["type"]] = event
        assert set(result) == {"event", "transaction"}
        return result

    reference = captured()
    monkeypatch.setenv("SENTRY_TRACES_SAMPLE_RATE", "1")
    provider = SentryErrorTracking(sentry_stub.dsn)
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"error-tracking": provider}
    )
    tracker = ErrorTracking(app.state.bonds)

    @app.get("/trace/{item}")
    async def capture(item: str):
        tracker.set_user({"id": "fixture-user"})
        tracker.capture_message(
            "Fixture operation", "warning", {"tags": {"source": "route"}}
        )
        return {"ok": True}

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        assert (await client.get("/trace/matched")).status_code == 200
        assert await tracker.flush()
    native = captured()
    assert sentry_stub.events.empty()
    for events in (reference, native):
        event, transaction = events["event"], events["transaction"]
        assert (
            event["contexts"]["trace"]["trace_id"]
            == transaction["contexts"]["trace"]["trace_id"]
        )
        assert transaction["contexts"]["trace"]["op"] == "http.server"
        assert transaction["start_timestamp"] <= transaction["timestamp"]
    for field in ("message", "level", "user", "environment", "tags"):
        assert native["event"][field] == reference["event"][field]
    assert (
        native["transaction"]["transaction"] == reference["transaction"]["transaction"]
    )
