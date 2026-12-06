"""Verify activity capture, sanitized logging, and authenticated HTTP delivery."""

import json
import logging
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

from molecule_api.activity import Activity, ActivityEvent
from molecule_api.bond import BondRegistry
from molecule_api.bonds.console_activity import ConsoleActivity
from molecule_api.bonds.http_activity import HttpActivity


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
