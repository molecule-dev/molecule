"""Verify activity capture, sanitized logging, and authenticated HTTP delivery."""

import asyncio
import json
import logging
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.activity import Activity, ActivityEvent
from molecule_api.bond import BondRegistry
from molecule_api.bonds.console_activity import ConsoleActivity
from molecule_api.bonds.console_logger import ConsoleLogger
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.http_activity import HttpActivity
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.default_bonds import DefaultBonds, NoopAnalytics
from molecule_api.emails import Address, Attachment, EmailMessage, EmailSendResult
from molecule_api.logger import Logs
from molecule_api.project import from_environment


async def test_activity_is_optional_and_keeps_captured_contents_out_of_logs(caplog):
    marker = uuid4().hex
    event: ActivityEvent = {
        "id": "record",
        "type": "email",
        "status": "captured",
        "timestamp": "2026-01-01T10:00:00Z",
        "payload": {"setupToken": marker},
        "summary": marker,
    }
    activity = Activity(BondRegistry())
    with caplog.at_level(logging.INFO):
        assert not activity.has_sink()
        await activity.record(event)
        assert not caplog.records
        sink = ConsoleActivity()
        activity.set_sink(sink)
        assert activity.has_sink() and activity.get_sink() is sink
        await activity.record(event)

        class FailingSink:
            async def record(self, _event):
                raise RuntimeError(marker)

        activity.set_sink(FailingSink())
        await activity.record(event)
    assert "[activity] email captured" in caplog.text
    assert "Activity sink failed (RuntimeError)" in caplog.text
    if marker in caplog.text:
        raise AssertionError(
            "The activity logger exposed private event or failure data"
        )


async def test_console_activity_routes_to_the_active_application_logger():
    first_output, second_output = StringIO(), StringIO()
    app = DefaultBonds(SQLitePool(":memory:")).setup("activity-console").app()
    logs = Logs(app.state.bonds)
    logs.set_level("info")
    activity = Activity(app.state.bonds)
    logs.set_logger(ConsoleLogger(stream=first_output))
    event: ActivityEvent = {
        "id": "event-1",
        "type": "email",
        "status": "sent",
        "timestamp": "2026-01-01T10:00:00Z",
        "recipient": "recipient@example.test",
        "summary": "nonpublic summary",
        "payload": {"setupToken": "private fixture"},
    }
    await activity.record(event)
    logs.set_logger(ConsoleLogger(stream=second_output))
    await activity.record({**event, "id": "event-2", "status": "failed"})
    for output, event_id, status in (
        (first_output, "event-1", "sent"),
        (second_output, "event-2", "failed"),
    ):
        message = output.getvalue()
        prefix = f"[activity] email {status} "
        assert message.startswith(prefix)
        assert json.loads(message.removeprefix(prefix)) == {
            "id": event_id,
            "type": "email",
            "status": status,
            "timestamp": event["timestamp"],
        }


async def test_console_activity_matches_original_logger_without_private_fields(caplog):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_ACTIVITY_CONSOLE_JS_DIR")
    if not node or not fixture:
        pytest.skip("The compiled TypeScript console activity fixture is required")
    private = uuid4().hex
    event: ActivityEvent = {
        "id": "event",
        "type": "email",
        "status": "sent",
        "timestamp": "2026-01-01T10:00:00Z",
        "recipient": private,
        "summary": private,
        "payload": {"marker": private},
        "result": {"marker": private},
    }
    script = """
import { readFileSync } from 'node:fs';
import { setLogger } from '@molecule/api-logger';
import { createConsoleSink, provider } from './dist/provider.js';
const event = JSON.parse(readFileSync(0, 'utf8'));
const events = [];
const noop = () => {};
setLogger({ trace: noop, debug: noop, info: (message, fields) => events.push([message, fields]), warn: noop, error: noop });
await provider.record(event);
setLogger({ trace: noop, debug: noop, info: () => { throw new Error(event.summary); }, warn: noop, error: noop });
await createConsoleSink().record(event);
process.stdout.write(JSON.stringify(events) + '\\n');
"""
    output = StringIO()
    logs = Logs(BondRegistry())
    logs.set_level("info")
    logs.set_logger(ConsoleLogger(stream=output))
    native = ConsoleActivity(logs)
    await native.record(event)

    class FailingLogger(ConsoleLogger):
        def info(self, *_args):
            raise RuntimeError(private)

    logs.set_logger(FailingLogger())
    with caplog.at_level(logging.INFO):
        await native.record(event)
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script,
        cwd=fixture, env={"PATH": os.environ.get("PATH", os.defpath)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    original, diagnostics = await asyncio.wait_for(
        process.communicate(json.dumps(event).encode()), 15
    )
    assert process.returncode == 0, "The original activity logger did not complete"
    leaked = private in output.getvalue() + caplog.text + (original + diagnostics).decode()
    assert not leaked
    expected = "[activity] email sent"
    assert json.loads(original.splitlines()[-1]) == [
        [expected, json.loads(output.getvalue().removeprefix(expected + " "))]
    ]
    assert "Activity logger failed." in caplog.text and b"Activity logger failed." in diagnostics


async def test_http_activity_forwards_only_to_configured_endpoint(monkeypatch, caplog):
    credential = uuid4().hex
    received = []
    event: ActivityEvent = {
        "id": "activity",
        "type": "channel",
        "status": "captured",
        "timestamp": "2026-01-01T10:00:00Z",
        "payload": {"name": "example"},
    }

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            authenticated = self.headers.get("Authorization") == f"Bearer {credential}"
            received.append(
                (self.path, authenticated, self.headers.get("X-Molecule-App-Id"), body)
            )
            self.send_response(503 if self.path.startswith("/fail") else 202)
            self.end_headers()
            self.wfile.write(
                credential.encode() if self.path.startswith("/fail") else b"accepted"
            )

        def log_message(self, _format, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            monkeypatch.delenv("MOLECULE_ACTIVITY_URL", raising=False)
            monkeypatch.setenv("MOLECULE_VAULT_TOKEN", credential)
            monkeypatch.setenv("MOLECULE_APP_ID", "test-app")
            sink = HttpActivity()
            await sink.record(event)
            assert not received
            monkeypatch.setenv("MOLECULE_ACTIVITY_URL", f"{url}/events?batch=test")
            await sink.record(event)
            assert received == [("/events?batch=test", True, "test-app", event)]
            assert "delivery failed" not in caplog.text
            await HttpActivity(url=f"{url}/fail").record(event)
        finally:
            server.shutdown()
            worker.join()
    assert "Activity HTTP delivery failed (503)" in caplog.text
    if credential in caplog.text:
        raise AssertionError("The activity HTTP sink exposed a credential")


async def test_email_capture_tees_at_the_project_bond_boundary(caplog):
    observed = []
    delivery = EmailSendResult(("person@example.test",), message_id="provider-message")
    transport_failure = RuntimeError(uuid4().hex)

    class CollectingSink:
        async def record(self, event):
            observed.append(event)

    class ForwardingTransport:
        async def send_mail(self, message):
            if message.subject == "reject":
                raise transport_failure
            return delivery

    message = EmailMessage(
        "sender@example.test",
        [Address("person@example.test", "Person"), "second@example.test"],
        "demo",
        attachments=(Attachment("demo.txt", b"Hi", "text/plain"),),
    )
    capture = EmailCapture()
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        providers={"activity-sink": CollectingSink(), "email": capture},
    )
    result = await capture.send_mail(message)
    assert app.state.bonds.require("email") is capture
    assert observed[-1]["status"] == "captured"
    assert observed[-1]["recipient"] == "person@example.test"
    assert observed[-1]["payload"]["attachments"][0]["content"] == {
        "type": "Buffer",
        "data": [72, 105],
    }
    assert result.message_id == f"captured-{observed[-1]['id']}"
    assert result.accepted == ("person@example.test", "second@example.test")
    assert capture.messages == (message,)

    tee = EmailCapture(ForwardingTransport(), activity=Activity(app.state.bonds))
    assert await tee.send_mail(message) is delivery
    assert observed[-1]["status"] == "sent"
    assert observed[-1]["result"]["messageId"] == "provider-message"
    with pytest.raises(RuntimeError) as failed:
        await tee.send_mail(EmailMessage(message.sender, message.to, "reject"))
    assert failed.value is transport_failure
    assert observed[-1]["status"] == "failed"
    assert observed[-1]["result"] == {"error": "Email delivery failed"}
    if str(transport_failure) in caplog.text:
        pytest.fail("A failed delivery exposed its error contents")


async def test_email_capture_tracks_only_safe_delivery_and_sink_failures(caplog):
    capture_error = RuntimeError(uuid4().hex)
    original_error = ValueError(uuid4().hex)
    calls = []
    observed = []
    received = asyncio.Event()

    class BrokenSink:
        async def record(self, event):
            calls.append(event["status"])
            raise capture_error

    class FixedTransport:
        async def send_mail(self, message):
            if message.subject == "reject":
                raise original_error
            return EmailSendResult(("reader@example.test",), message_id="delivered")

    class TestAnalytics(NoopAnalytics):
        async def track(self, event):
            observed.append(event)
            if len(observed) >= 2:
                received.set()

    capture = EmailCapture(FixedTransport())
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        providers={
            "activity-sink": BrokenSink(),
            "email": capture,
            "analytics": TestAnalytics(),
        },
    )
    assert app.state.bonds.require("email") is capture
    delivered = await capture.send_mail(
        EmailMessage("sender@example.test", "reader@example.test", "delivered")
    )
    assert delivered.message_id == "delivered"
    with pytest.raises(ValueError) as failed:
        await capture.send_mail(
            EmailMessage("sender@example.test", "reader@example.test", "reject")
        )
    assert failed.value is original_error
    await asyncio.wait_for(received.wait(), 2)
    assert calls == ["sent", "failed"]
    assert {event["properties"]["operation"]: event for event in observed} == {
        operation: {
            "name": "bond.failure",
            "properties": {
                "bond": "emails-capture",
                "operation": operation,
                "errorName": error_name,
            },
        }
        for operation, error_name in (
            ("record", "ActivitySinkError"),
            ("send", "EmailDeliveryError"),
        )
    }
    assert str(capture_error) not in caplog.text
    assert str(original_error) not in caplog.text


async def test_email_capture_intercept_and_tee_match_typescript_contract():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/emails/capture/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the TypeScript email capture provider are required")
    reference = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { registerHooks } from 'node:module';
        globalThis.captured = [];
        const mocks = new Map([
          ['@molecule/api-activity', 'export const getSink = () => ({ record: async event => globalThis.captured.push(event) })'],
          ['@molecule/api-analytics', 'export const trackBondFailure = () => {}'],
        ]);
        registerHooks({ resolve(specifier, context, next) {
          return mocks.has(specifier)
            ? next('data:text/javascript,' + encodeURIComponent(mocks.get(specifier)), context)
            : next(specifier, context);
        }});
        const { createEmailCaptureProvider } = await import(process.argv[1]);
        const message = { from: 'sender@example.test', to: [{ address: 'reader@example.test', name: 'Reader' }, 'other@example.test'],
          subject: 'Fixture', text: 'Preview', cc: [], bcc: [], attachments: [], headers: {} };
        const intercepted = await createEmailCaptureProvider().sendMail(message);
        const tee = createEmailCaptureProvider({ sendMail: async () => ({
          accepted: ['reader@example.test'], rejected: ['other@example.test'], messageId: 'delivery',
        }) });
        await tee.sendMail(message);
        const redactIdentifiers = ({ id, timestamp, result, ...event }) => ({ ...event,
          result: { ...result, messageId: result.messageId === `captured-${id}` ? 'synthetic' : result.messageId } });
        console.log(JSON.stringify({ accepted: intercepted.accepted, events: globalThis.captured.map(redactIdentifiers) }));
        """,
            source.as_uri(),
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    events = []

    class Sink:
        async def record(self, event):
            events.append(event)

    class Forwarder:
        async def send_mail(self, _message):
            return EmailSendResult(
                ("reader@example.test",), ("other@example.test",), "delivery"
            )

    activity = Activity(BondRegistry())
    activity.set_sink(Sink())
    message = EmailMessage(
        "sender@example.test",
        [Address("reader@example.test", "Reader"), "other@example.test"],
        "Fixture",
        text="Preview",
    )
    receipt = await EmailCapture(activity=activity).send_mail(message)
    await EmailCapture(Forwarder(), activity=activity).send_mail(message)
    for event in events:
        event.pop("timestamp")
        identifier = event.pop("id")
        if event["result"]["messageId"] == f"captured-{identifier}":
            event["result"]["messageId"] = "synthetic"
    assert json.loads(
        json.dumps({"accepted": receipt.accepted, "events": events})
    ) == json.loads(reference.stdout)
