"""Named notification providers and signed HTTP wire contracts."""

import asyncio
import hmac
import json
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.slack_notifications import SlackNotifications
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.webhook_notifications import WebhookNotifications
from molecule_api.notifications import Notifications
from molecule_api.project import from_environment
from molecule_api.secrets import Secrets


@pytest.mark.asyncio
async def test_named_notification_channels_fan_out_concurrently_and_preserve_order():
    gate = asyncio.Event()
    outcome = []

    class Slow:
        name = "slow"

        async def send(self, notification):
            await gate.wait()
            outcome.append("slow")
            return {"success": True}

    class Failing:
        name = "other"

        async def send(self, notification):
            outcome.append("failed")
            gate.set()
            raise RuntimeError("Private failure in an application channel")

    channels = Notifications(BondRegistry())
    assert not channels.has_provider()
    assert channels.get_provider("empty") is None
    assert await channels.notify_all({"subject": "none", "body": "none"}) == []
    channels.set_provider("configured-channel", Slow())
    channels.set_provider("other", Failing())
    assert channels.has_provider()
    assert list(channels.get_all_providers()) == ["configured-channel", "other"]
    first, second = await asyncio.wait_for(
        channels.notify_all({"subject": "Ready", "body": "Shipping"}), timeout=2
    )
    assert outcome == ["failed", "slow"]
    assert first["channel"] == "configured-channel" and first["success"]
    assert (
        second["channel"] == "other"
        and not second["success"]
        and second["error"] == "RuntimeError"
    )
    assert first["sentAt"] == second["sentAt"] and first["sentAt"].endswith("Z")


@pytest.mark.asyncio
async def test_configured_webhook_and_slack_wire_and_provider_lifetime(
    monkeypatch, caplog
):
    records = {}
    signed_secret = uuid4().hex
    test_token = uuid4().hex

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            _, path, _ = head[0].split(" ", 2)
            headers = dict(line.lower().split(": ", 1) for line in head[1:] if line)
            content = await reader.readexactly(int(headers["content-length"]))
            kind = path.split("/")[1]
            records[kind] = headers, content
            reply = "503 Unavailable" if kind == "slack" else "200 OK"
            writer.write(
                f"HTTP/1.1 {reply}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode()
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    origin = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
    webhook = WebhookNotifications(f"{origin}/webhook", signed_secret)
    slack = SlackNotifications(f"{origin}/slack/{test_token}")
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        named_providers={"notifications": {"webhook": webhook, "slack": slack}},
    )
    caplog.set_level("DEBUG", logger="httpx")
    caplog.set_level("DEBUG", logger="httpcore")
    async with server, app.router.lifespan_context(app):
        secrets = Secrets(app.state.bonds)
        assert secrets.get_secret_definition("NOTIFICATIONS_WEBHOOK_SECRET")
        assert secrets.get_secret_definition("NOTIFICATIONS_SLACK_WEBHOOK_URL")
        channels = Notifications(app.state.bonds)
        assert channels.get_provider("webhook") is webhook
        results = await channels.notify_all(
            {
                "subject": "Molecule",
                "body": "Release",
                "metadata": {"subject": "Metadata", "attempt": 1},
            }
        )
        assert (
            results[0]["success"]
            and not results[1]["success"]
            and "503" in results[1]["error"]
        )
        headers, body = records["webhook"]
        assert (
            headers["x-signature-256"]
            == "sha256=" + hmac.new(signed_secret.encode(), body, "sha256").hexdigest()
        )
        decoded = json.loads(body)
        assert decoded["subject"] == "Molecule" and decoded["body"] == "Release"
        assert decoded["metadata"] == {"subject": "Metadata", "attempt": 1} and decoded[
            "timestamp"
        ].endswith("Z")
        assert json.loads(records["slack"][1]) == {"text": "*Molecule*\nRelease"}
    assert (
        not webhook._http._endpoint._transports
        and not slack._http._endpoint._transports
    )
    assert test_token not in caplog.text and signed_secret not in caplog.text


async def test_unconfigured_outbound_notification_bonds_return_failures():
    payload = {"subject": "Not sent", "body": "No destination"}
    for provider in [WebhookNotifications(), SlackNotifications()]:
        try:
            result = await provider.send(payload)
            assert not result["success"] and "URL not configured" in result["error"]
        finally:
            await provider.close()
    malformed = WebhookNotifications("http://[invalid")
    try:
        result = await malformed.send(payload)
        assert not result["success"]
    finally:
        await malformed.close()
