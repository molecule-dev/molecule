"""Channel capture, vendor REST stubs, signature verification, and inbound normalization."""

import asyncio
import hmac
import json
from dataclasses import dataclass, field
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from molecule_api.activity import Activity
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_channel import ChannelCapture
from molecule_api.bonds.discord_channel import DiscordChannel
from molecule_api.bonds.messenger_channel import MessengerChannel
from molecule_api.bonds.slack_channel import SlackChannel
from molecule_api.bonds.telegram_channel import TelegramChannel
from molecule_api.bonds.whatsapp_channel import WhatsAppChannel
from molecule_api.channel import Channels


@dataclass
class Request:
    target: str = field(repr=False)
    authorization: str = field(repr=False)
    body: dict


@pytest.fixture
async def channel_server(monkeypatch):
    requests = []
    responses = asyncio.Queue()
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            _, target, _ = head[0].split(" ", 2)
            headers = dict(line.split(": ", 1) for line in head[1:] if line)
            content = await reader.readexactly(int(headers["Content-Length"]))
            requests.append(
                Request(target, headers.get("Authorization", ""), json.loads(content))
            )
            status, data = (
                responses.get_nowait() if not responses.empty() else (400, {})
            )
            encoded = json.dumps(data).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(encoded)}\r\nConnection: close\r\n\r\n".encode()
                + encoded
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with listener:
        yield (
            f"http://127.0.0.1:{listener.sockets[0].getsockname()[1]}",
            requests,
            responses,
        )


@pytest.mark.asyncio
async def test_channel_registry_and_capture_with_forwarding_and_bytes():
    events = []

    class Sink:
        async def record(self, event):
            events.append(event)
            raise RuntimeError("stub sink failure")

    class FailingChannel(ChannelCapture):
        async def send_message(self, to, message):
            raise RuntimeError("stub send failure")

    bonds = BondRegistry()
    activity = Activity(bonds)
    activity.set_sink(Sink())
    channels = Channels(bonds)
    assert not channels.has_provider()
    capture = ChannelCapture(activity=activity)
    channels.set_provider(capture, name="first")
    channels.set_provider(ChannelCapture(), name="second")
    assert (
        channels.require_provider() is capture
        and channels.require_provider_by_name("first") is capture
    )
    assert list(channels.get_all_providers()) == ["first", "second"]
    assert not capture.verify_webhook_signature({}, b"{}")
    assert capture.list_supported_features()["attachments"]
    assert capture.parse_inbound({"sample": True})["payload"] == {"sample": True}
    sent = await capture.send_message(
        "sample", {"kind": "media", "attachments": [{"data": b"AB"}]}
    )
    assert sent["messageId"].startswith("captured-")
    [stored] = events
    assert stored["status"] == "captured"
    [attachment] = stored["payload"]["message"]["attachments"]
    assert attachment["data"] == {"type": "Buffer", "data": [65, 66]}
    with pytest.raises(RuntimeError, match="stub send failure"):
        await ChannelCapture(FailingChannel(), activity=activity).send_message(
            "sample", {"kind": "text", "text": "body"}
        )
    assert events[-1]["status"] == "failed"
    assert events[-1]["result"] == {"error": "RuntimeError"}


@pytest.mark.asyncio
async def test_slack_rich_message_signed_events_and_slash_commands(channel_server):
    endpoint, requests, responses = channel_server
    fixture_token, fixture_secret = uuid4().hex, uuid4().hex
    provider = SlackChannel(
        fixture_token, fixture_secret, endpoint=endpoint, clock=lambda: 1760000000
    )
    try:
        responses.put_nowait((200, {"ok": True, "ts": "1760000000.123456"}))
        sent = await provider.send_message(
            "C01",
            {
                "kind": "rich",
                "text": "Review",
                "thread_id": "1759999999.1",
                "buttons": [{"label": "Accept", "value": "accept"}],
                "attachments": [
                    {
                        "filename": "preview.jpg",
                        "contentType": "image/jpeg",
                        "url": "https://example.test/preview",
                    }
                ],
            },
        )
        assert sent["messageId"] == "1760000000.123456"
        [request] = requests
        assert request.target == "/chat.postMessage"
        assert hmac.compare_digest(request.authorization, f"Bearer {fixture_token}")
        assert request.body["thread_ts"] == "1759999999.1"
        assert request.body["blocks"][1]["elements"][0]["action_id"] == "mol_action_0"
        assert request.body["attachments"][0]["image_url"].endswith("preview")

        raw = b'{"text":"hey"}'
        stamp = "1760000000"
        signature = (
            "v0="
            + hmac.new(
                fixture_secret.encode(), f"v0:{stamp}:".encode() + raw, "sha256"
            ).hexdigest()
        )
        headers = {"X-Slack-Signature": signature, "X-Slack-Request-Timestamp": stamp}
        assert provider.verify_webhook_signature(headers, raw)
        assert not provider.verify_webhook_signature(headers, b"{}")
        headers["X-Slack-Request-Timestamp"] = "1759999600"
        assert not provider.verify_webhook_signature(headers, raw)
        payload = {
            "type": "event_callback",
            "event": {"user": "U01", "text": "hi", "thread_ts": "T01", "ts": stamp},
        }
        event = provider.parse_inbound(payload)
        assert event["from"] == "U01" and event["thread_id"] == "T01"
        assert (
            provider.parse_inbound("command=%2Freview&user_id=U02&text=approve+it")[
                "text"
            ]
            == "/review approve it"
        )
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_telegram_media_thread_and_authenticated_inbound_callback(channel_server):
    endpoint, requests, responses = channel_server
    fixture_token, fixture_secret = uuid4().hex, uuid4().hex
    provider = TelegramChannel(fixture_token, fixture_secret, endpoint=endpoint)
    try:
        for filename, method in [
            ("preview.png", "sendPhoto"),
            ("paper.pdf", "sendDocument"),
        ]:
            responses.put_nowait(
                (200, {"ok": True, "result": {"message_id": 205, "date": 1760000000}})
            )
            sent = await provider.send_message(
                "-10001",
                {
                    "kind": "media",
                    "text": "Preview",
                    "thread_id": "4",
                    "attachments": [
                        {"filename": filename, "url": "https://example.test/file"}
                    ],
                    "buttons": [{"label": "Open", "value": "open"}],
                },
            )
            assert sent["messageId"] == "205"
            assert requests[-1].target.endswith(f"/{method}")
            assert (
                requests[-1].body["parse_mode"] == "HTML"
                and requests[-1].body["message_thread_id"] == 4
            )
            assert (
                requests[-1].body["reply_markup"]["inline_keyboard"][0][0][
                    "callback_data"
                ]
                == "open"
            )
        assert provider.verify_webhook_signature(
            {"X-Telegram-Bot-Api-Secret-Token": fixture_secret}, b"{}"
        )
        assert not provider.verify_webhook_signature({}, b"{}")
        callback = provider.parse_inbound(
            {
                "callback_query": {
                    "from": {"id": 12},
                    "data": "open",
                    "message": {"message_thread_id": 4},
                }
            }
        )
        assert (
            callback["from"] == "12"
            and callback["text"] == "open"
            and callback["thread_id"] == "4"
        )
        message = provider.parse_inbound(
            {
                "message": {
                    "from": {"id": 12},
                    "caption": "Image",
                    "photo": [{"file_unique_id": "preview"}],
                }
            }
        )
        assert message["attachments"][0]["filename"] == "preview"
        assert not provider.list_supported_features()["signedWebhooks"]
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_discord_rest_and_ed25519_verification(channel_server):
    endpoint, requests, responses = channel_server
    fixture_token = uuid4().hex
    signing_key = Ed25519PrivateKey.generate()
    public = signing_key.public_key().public_bytes_raw().hex()
    provider = DiscordChannel(fixture_token, public, endpoint=endpoint)
    try:
        responses.put_nowait((200, {"id": "one", "timestamp": "2026-03-05T05:30:00Z"}))
        sent = await provider.send_message(
            "123",
            {
                "kind": "rich",
                "text": "Options",
                "thread_id": "123",
                "buttons": [{"label": "Pick", "value": "picked"}],
            },
        )
        assert sent["messageId"] == "one" and sent["deliveredAt"].hour == 5
        [request] = requests
        assert request.target == "/channels/123/messages"
        assert hmac.compare_digest(request.authorization, f"Bot {fixture_token}")
        assert request.body["components"][0]["components"][0]["custom_id"] == "picked"
        stamp, raw = "1760000000", b'{"sample":1}'
        signature = signing_key.sign(stamp.encode() + raw).hex()
        headers = {"X-Signature-Timestamp": stamp, "X-Signature-Ed25519": signature}
        assert provider.verify_webhook_signature(headers, raw)
        assert not provider.verify_webhook_signature(headers, b"{}")
        assert not provider.verify_webhook_signature(
            {**headers, "X-Signature-Ed25519": "g" * 128}, raw
        )
        parsed = provider.parse_inbound(
            {
                "type": 2,
                "data": {"name": "review"},
                "member": {"user": {"id": "X"}},
                "channel_id": "123",
            }
        )
        assert (
            parsed["text"] == "/review"
            and parsed["from"] == "X"
            and parsed["thread_id"] == "123"
        )
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_meta_graph_messenger_and_whatsapp_outbound_and_receipts(
    channel_server, caplog
):
    endpoint, requests, responses = channel_server
    fixture_token, fixture_secret = uuid4().hex, uuid4().hex
    messenger = MessengerChannel(fixture_token, fixture_secret, endpoint=endpoint)
    whatsapp = WhatsAppChannel(
        fixture_token, "phone", fixture_secret, endpoint=endpoint
    )
    caplog.set_level("DEBUG", logger="httpcore")
    caplog.set_level("DEBUG", logger="httpx")
    try:
        responses.put_nowait((200, {"message_id": "messenger-id"}))
        buttons = [{"label": str(index), "value": str(index)} for index in range(4)]
        sent = await messenger.send_message(
            "psid", {"kind": "rich", "text": "Select", "buttons": buttons}
        )
        assert sent["messageId"] == "messenger-id"
        target = urlsplit(requests[0].target)
        assert target.path == "/v22.0/me/messages"
        assert hmac.compare_digest(
            parse_qs(target.query)["access_token"][0], fixture_token
        )
        assert len(requests[0].body["message"]["quick_replies"]) == 4

        template = {
            "kind": "rich",
            "payload": {
                "template": {
                    "name": "order_ready",
                    "language": "en",
                    "bodyParameters": ["item"],
                }
            },
        }
        for payload, expected in [
            (template, "template"),
            ({"kind": "rich", "buttons": buttons, "text": "Select"}, "interactive"),
            (
                {
                    "kind": "media",
                    "attachments": [
                        {
                            "url": "https://example.test/preview",
                            "filename": "photo.webp",
                        }
                    ],
                },
                "sticker",
            ),
        ]:
            responses.put_nowait((200, {"messages": [{"id": "wamid"}]}))
            result = await whatsapp.send_message("recipient", payload)
            assert (
                result["messageId"] == "wamid" and requests[-1].body["type"] == expected
            )
            assert requests[-1].target == "/v22.0/phone/messages"
            assert hmac.compare_digest(
                requests[-1].authorization, f"Bearer {fixture_token}"
            )
        assert len(requests[2].body["interactive"]["action"]["buttons"]) == 3

        raw = b'{"signed":true}'
        signature = (
            "sha256=" + hmac.new(fixture_secret.encode(), raw, "sha256").hexdigest()
        )
        for provider in [messenger, whatsapp]:
            assert provider.verify_webhook_signature(
                {"X-Hub-Signature-256": signature}, raw
            )
            assert not provider.verify_webhook_signature(
                {"X-Hub-Signature-256": signature}, b"{}"
            )
        message = messenger.parse_inbound(
            {
                "entry": [
                    {
                        "messaging": [
                            {
                                "sender": {"id": "psid"},
                                "message": {"quick_reply": {"payload": "selected"}},
                            }
                        ]
                    }
                ]
            }
        )
        assert message["from"] == "psid" and message["text"] == "selected"
        response = whatsapp.parse_inbound(
            {
                "entry": [
                    {
                        "changes": [
                            {
                                "value": {
                                    "messages": [
                                        {
                                            "from": "sender",
                                            "type": "interactive",
                                            "interactive": {
                                                "list_reply": {"id": "selected"}
                                            },
                                        }
                                    ]
                                }
                            }
                        ]
                    }
                ]
            }
        )
        assert response["from"] == "sender" and response["text"] == "selected"
    finally:
        await messenger.close()
        await whatsapp.close()
    assert fixture_token not in caplog.text and fixture_secret not in caplog.text
