"""Named notification providers and signed HTTP wire contracts."""

import asyncio
import hmac
import json
import os
import shutil
import subprocess
from pathlib import Path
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
            if kind == "slack-timeout":
                await reader.read()
                return
            reply = "503 Unavailable" if kind in {"slack", "webhook-fail"} else "200 OK"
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
    monkeypatch.setenv("NOTIFICATIONS_WEBHOOK_URL", f"{origin}/webhook")
    monkeypatch.setenv("NOTIFICATIONS_WEBHOOK_SECRET", signed_secret)
    webhook = WebhookNotifications()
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

        slow = SlackNotifications(f"{origin}/slack-timeout/{test_token}", timeout=0.05)
        try:
            timeout = await slow.send({"subject": "Molecule", "body": "Release"})
            assert not timeout["success"] and "Timeout" in timeout["error"]
            assert test_token not in timeout["error"]
        finally:
            await slow.close()
        node = shutil.which("node")
        source = (
            Path(__file__).resolve().parents[2]
            / "packages/api/bonds/notifications/slack/src/provider.ts"
        )
        if node is not None and source.is_file():
            reference = await asyncio.to_thread(
                subprocess.run,
                [
                    node,
                    "--input-type=module",
                    "-e",
                    """
                import { readFileSync } from 'node:fs';
                import { registerHooks } from 'node:module';
                registerHooks({ resolve(name, context, next) {
                  return name === './secrets.js' ? next('data:text/javascript,export{}', context)
                    : next(name, context);
                }});
                const { createProvider } = await import(process.argv[1]);
                const { destination } = JSON.parse(readFileSync(0, 'utf8'));
                const payload = { subject: 'Molecule', body: 'Release', metadata: { attempt: 1 } };
                const failure = await createProvider({ webhookUrl: destination + '/slack' }).send(payload);
                const success = await createProvider({ webhookUrl: destination + '/slack-accepted' }).send(payload);
                const missing = await createProvider({ webhookUrl: '' }).send(payload);
                console.log(JSON.stringify({ failure, success, missing }));
                """,
                    source.as_uri(),
                ],
                input=json.dumps({"destination": origin}),
                env={**os.environ, "NO_PROXY": "127.0.0.1"},
                capture_output=True,
                text=True,
                check=True,
                timeout=15,
            )
            payload = {
                "subject": "Molecule",
                "body": "Release",
                "metadata": {"attempt": 1},
            }
            monkeypatch.setenv(
                "NOTIFICATIONS_SLACK_WEBHOOK_URL", origin + "/slack-accepted"
            )
            accepted = SlackNotifications()
            missing = SlackNotifications("")
            try:
                assert {
                    "failure": await slack.send(payload),
                    "success": await accepted.send(payload),
                    "missing": await missing.send(payload),
                } == json.loads(reference.stdout)
                assert records["slack"][1] == records["slack-accepted"][1]
            finally:
                await accepted.close()
                await missing.close()

        unsigned = WebhookNotifications(f"{origin}/webhook-unsigned", "")
        failed = WebhookNotifications(f"{origin}/webhook-fail")
        try:
            payload = {"subject": "Molecule", "body": "Release"}
            assert await unsigned.send(payload) == {"success": True}
            assert "x-signature-256" not in records["webhook-unsigned"][0]
            assert "metadata" not in json.loads(records["webhook-unsigned"][1])
            assert await failed.send(payload) == {
                "success": False,
                "error": "Webhook returned HTTP 503",
            }
        finally:
            await unsigned.close()
            await failed.close()
        webhook_source = source.parents[2] / "webhook/src/provider.ts"
        if node is not None and webhook_source.is_file():
            reference = await asyncio.to_thread(
                subprocess.run,
                [
                    node,
                    "--input-type=module",
                    "-e",
                    """
                import { readFileSync } from 'node:fs';
                import { registerHooks } from 'node:module';
                registerHooks({ resolve(name, context, next) {
                  return name === './secrets.js' ? next('data:text/javascript,export{}', context)
                    : next(name, context);
                }});
                const { destination, secret, notification, timestamp } = JSON.parse(readFileSync(0, 'utf8'));
                const { createProvider } = await import(process.argv[1]);
                globalThis.Date = class extends Date { constructor() { super(timestamp); } };
                const result = await createProvider({ url: destination, secret }).send(notification);
                console.log(JSON.stringify(result));
                """,
                    webhook_source.as_uri(),
                ],
                input=json.dumps(
                    {
                        "destination": origin + "/webhook-reference",
                        "secret": signed_secret,
                        "notification": {
                            key: decoded[key] for key in ("subject", "body", "metadata")
                        },
                        "timestamp": decoded["timestamp"],
                    }
                ),
                env={**os.environ, "NO_PROXY": "127.0.0.1"},
                capture_output=True,
                text=True,
                check=True,
                timeout=15,
            )
            assert json.loads(reference.stdout) == {"success": True}
            reference_headers, reference_body = records["webhook-reference"]
            assert reference_body == body
            assert reference_headers["x-signature-256"] == headers["x-signature-256"]
    assert (
        not webhook._http._endpoint._transports
        and not slack._http._endpoint._transports
    )
    assert test_token not in caplog.text and signed_secret not in caplog.text


async def test_unconfigured_outbound_notification_bonds_return_failures(monkeypatch):
    monkeypatch.delenv("NOTIFICATIONS_SLACK_WEBHOOK_URL", raising=False)
    monkeypatch.delenv("NOTIFICATIONS_WEBHOOK_URL", raising=False)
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
