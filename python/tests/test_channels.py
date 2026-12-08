"""Channel capture, vendor REST stubs, signature verification, and inbound normalization."""

import asyncio
import hmac
import json
import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path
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
            headers = {key.lower(): value for key, value in headers.items()}
            content = await reader.readexactly(int(headers["content-length"]))
            if "application/x-www-form-urlencoded" in headers.get("content-type", ""):
                fields = {name: values[-1] for name, values in parse_qs(content.decode(), keep_blank_values=True).items()}
                for name in ("blocks", "attachments"):
                    if name in fields:
                        fields[name] = json.loads(fields[name])
            else:
                fields = json.loads(content)
            requests.append(Request(target, headers.get("authorization", ""), fields))
            status, data = (
                responses.get_nowait() if not responses.empty() else (400, {})
            )
            encoded = json.dumps(data).encode()
            retry = "Retry-After: 1\r\n" if status == 429 else ""
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(encoded)}\r\n{retry}Connection: close\r\n\r\n".encode()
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


async def _node_channel(vendor, config, recipient, message, headers, signature_body, inbound):
    node = shutil.which("node")
    root = Path(__file__).resolve().parents[2]
    fixture = os.getenv("MOLECULE_TEST_CHANNEL_JS_DIR") or os.getenv("MOLECULE_TEST_UTILITY_JS_DIR")
    if not node or not fixture:
        pytest.skip("The original Node channel providers and pinned peers are required")
    source = root / f"packages/api/bonds/channel/{vendor}/src/provider.ts"
    script = """
    import {existsSync, readFileSync} from 'node:fs';
    import {registerHooks} from 'node:module';
    import {pathToFileURL} from 'node:url';
    import {inspect} from 'node:util';
    const fixture = pathToFileURL(process.argv[2]).href;
    registerHooks({resolve(specifier,context,next) {
      if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith('file:')) {
        const actual = new URL(specifier.replace(/\\.js$/, '.ts'), context.parentURL);
        if (existsSync(actual)) return {shortCircuit:true,url:actual.href};
      }
      if (specifier.startsWith('@molecule/') || specifier.startsWith('@slack/')) {
        return next(specifier,{...context,parentURL:fixture});
      }
      return next(specifier,context);
    }});
    const {createProvider} = await import(process.argv[1]);
    const data = JSON.parse(readFileSync(0,'utf8'));
    if (data.vendor === 'slack') {
      const {WebClient} = await import('@slack/web-api');
      Date.now = () => 1760000000000;
      data.config.webClient = new WebClient(data.config.botToken, {
        slackApiUrl:data.config.slackApiUrl, rejectRateLimitedCalls:true,
        retryConfig:{retries:0}, timeout:3000,
      });
    }
    const channel = createProvider(data.config);
    const receipt = await channel.sendMessage(data.recipient,data.message);
    const accepted = channel.verifyWebhookSignature(data.headers,data.body);
    const rejected = channel.verifyWebhookSignature({},data.body);
    const inbound = channel.parseInbound(data.inbound);
    let privateFailure = false;
    try {
      await channel.sendMessage(data.recipient,data.message);
    } catch (error) {
      const diagnostic = inspect(error);
      const privateValues = [data.config.botToken,data.config.pageAccessToken,data.config.accessToken,
        data.config.webhookSecret,data.config.appSecret,data.config.signingSecret].filter(Boolean);
      privateFailure = /HTTP 429/.test(diagnostic) && privateValues.every(value => !diagnostic.includes(value));
    }
    console.log(JSON.stringify({receipt,accepted,rejected,privateFailure,inbound:{
      from:inbound.from,text:inbound.text,thread:inbound.thread_id ?? null,
    }}));
    """
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, source.as_uri(),
        str(Path(fixture).resolve() / "package.json"),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={"PATH": os.environ.get("PATH", os.defpath), "NO_PROXY": "127.0.0.1"},
    )
    payload = {
        "vendor": vendor, "config": config, "recipient": recipient, "message": message,
        "headers": headers, "body": signature_body, "inbound": inbound,
    }
    try:
        output, _ = await asyncio.wait_for(process.communicate(json.dumps(payload).encode()), 15)
    except TimeoutError:
        if process.returncode is None:
            process.kill()
            await process.wait()
        pytest.fail("The isolated Node channel fixture timed out", pytrace=False)
    if process.returncode != 0:
        pytest.fail(f"The original {vendor} channel fixture did not complete", pytrace=False)
    return json.loads(output.splitlines()[-1])


@pytest.mark.parametrize("vendor", ("discord", "telegram"))
async def test_discord_and_telegram_match_original_wire_and_signature_contract(vendor, channel_server):
    endpoint, requests, responses = channel_server
    token = uuid4().hex
    body = '{"fixture":true}'
    message = {"kind": "rich", "text": "Choose a file", "thread_id": "8", "buttons": [
        {"label": "Open", "value": "fixture-open"},
    ]}
    if vendor == "discord":
        signing_key = Ed25519PrivateKey.generate()
        public = signing_key.public_key().public_bytes_raw().hex()
        stamp = "1760000000"
        headers = {"X-Signature-Timestamp": stamp,
                   "X-Signature-Ed25519": signing_key.sign((stamp + body).encode()).hex()}
        provider = DiscordChannel(token, public, endpoint=endpoint)
        config = {"apiBaseUrl": endpoint, "botToken": token, "publicKey": public}
        inbound = {"type": 2, "data": {"name": "open"},
                   "member": {"user": {"id": "12"}}, "channel_id": "8"}
        receipt = {"id": "201", "timestamp": "2026-03-05T05:30:00Z"}
    else:
        secret = uuid4().hex
        headers = {"X-Telegram-Bot-Api-Secret-Token": secret}
        provider = TelegramChannel(token, secret, endpoint=endpoint)
        config = {"apiBaseUrl": endpoint, "botToken": token, "webhookSecret": secret}
        inbound = {"callback_query": {"data": "open", "from": {"id": 12},
                                      "message": {"message_thread_id": 8}}}
        receipt = {"ok": True, "result": {"message_id": 201, "date": 1760000000}}
    try:
        for _ in range(2):
            responses.put_nowait((200, receipt))
        for _ in range(2):
            responses.put_nowait((429, {"description": token, "retry_after": 10}))
        expected = await provider.send_message("31", message)
        original = await _node_channel(vendor, config, "31", message, headers, body, inbound)
        with pytest.raises(RuntimeError, match="HTTP 429") as failure:
            await provider.send_message("31", message)
        if token in str(failure.value):
            pytest.fail("The channel exposed a private credential in an error", pytrace=False)
        assert original["privateFailure"]
        native_request, original_request = requests[:2]
        # These fields can carry the fixture credentials, so compare them without
        # placing either value in an assertion diagnostic.
        if not (
            hmac.compare_digest(native_request.target, original_request.target)
            and hmac.compare_digest(native_request.authorization, original_request.authorization)
        ):
            pytest.fail("The Node and Python channel destinations or credentials differ", pytrace=False)
        assert native_request.body == original_request.body
        assert original["receipt"]["messageId"] == expected["messageId"]
        assert original["accepted"] == provider.verify_webhook_signature(headers, body.encode())
        assert original["rejected"] == provider.verify_webhook_signature({}, body.encode())
        parsed = provider.parse_inbound(inbound)
        assert original["inbound"] == {
            "from": parsed["from"], "text": parsed["text"], "thread": parsed.get("thread_id"),
        }
    finally:
        await provider.close()


@pytest.mark.parametrize("vendor", ("messenger", "whatsapp"))
async def test_meta_channels_match_original_graph_messages_and_signed_replies(vendor, channel_server):
    endpoint, requests, responses = channel_server
    token, secret = uuid4().hex, uuid4().hex
    body = '{"signed":true}'
    headers = {"X-Hub-Signature-256": "sha256=" + hmac.new(secret.encode(), body.encode(), "sha256").hexdigest()}
    message = {"kind": "rich", "text": "Select", "buttons": [
        {"label": str(index), "value": str(index)} for index in range(5)
    ]}
    config = {"apiBaseUrl": endpoint, "appSecret": secret}
    if vendor == "messenger":
        provider = MessengerChannel(token, secret, endpoint=endpoint)
        config["pageAccessToken"] = token
        inbound = {"entry": [{"messaging": [{
            "sender": {"id": "owner"}, "message": {"quick_reply": {"payload": "choice"}},
        }]}]}
        receipt = {"message_id": "graph-201"}
    else:
        provider = WhatsAppChannel(token, "phone", secret, endpoint=endpoint)
        config.update({"accessToken": token, "phoneNumberId": "phone"})
        inbound = {"entry": [{"changes": [{"value": {"messages": [{
            "from": "owner", "type": "interactive", "interactive": {"list_reply": {"id": "choice"}},
        }]}}]}]}
        receipt = {"messages": [{"id": "graph-201"}]}
    try:
        for _ in range(2):
            responses.put_nowait((200, receipt))
        for _ in range(2):
            responses.put_nowait((429, {"error": {"message": token, "code": 429}}))
        expected = await provider.send_message("31", message)
        original = await _node_channel(vendor, config, "31", message, headers, body, inbound)
        with pytest.raises(RuntimeError, match="HTTP 429") as failure:
            await provider.send_message("31", message)
        if token in str(failure.value):
            pytest.fail("A Graph channel exposed a private credential in an error", pytrace=False)
        assert original["privateFailure"]
        native_request, original_request = requests[:2]
        if not (
            hmac.compare_digest(native_request.target, original_request.target)
            and hmac.compare_digest(native_request.authorization, original_request.authorization)
        ):
            pytest.fail("The Graph channel authentication did not match across runtimes", pytrace=False)
        assert native_request.body == original_request.body
        assert original["receipt"]["messageId"] == expected["messageId"]
        assert original["accepted"] == provider.verify_webhook_signature(headers, body.encode())
        assert original["rejected"] == provider.verify_webhook_signature({}, body.encode())
        inbound_message = provider.parse_inbound(inbound)
        assert original["inbound"] == {
            "from": inbound_message["from"], "text": inbound_message["text"],
            "thread": inbound_message.get("thread_id"),
        }
    finally:
        await provider.close()


async def test_slack_matches_original_sdk_request_and_signed_event_contract(channel_server):
    endpoint, requests, responses = channel_server
    token, secret = uuid4().hex, uuid4().hex
    stamp, body = "1760000000", '{"text":"fixture"}'
    signature = hmac.new(secret.encode(), f"v0:{stamp}:{body}".encode(), "sha256").hexdigest()
    headers = {"X-Slack-Signature": f"v0={signature}", "X-Slack-Request-Timestamp": stamp}
    message = {
        "kind": "rich", "text": "Review", "thread_id": "1759999999.1",
        "buttons": [{"label": "Accept", "value": "accept"}],
        "attachments": [{"filename": "preview.jpg", "contentType": "image/jpeg",
                         "url": "https://example.test/preview"}],
    }
    inbound = {
        "type": "event_callback",
        "event": {"user": "U01", "text": "hi", "thread_ts": "T01", "ts": stamp},
    }
    provider = SlackChannel(token, secret, endpoint=endpoint, clock=lambda: 1760000000)
    config = {"botToken": token, "signingSecret": secret, "slackApiUrl": endpoint}
    try:
        for _ in range(2):
            responses.put_nowait((200, {"ok": True, "ts": "1760000000.123456"}))
        for _ in range(2):
            responses.put_nowait((429, {"ok": False, "error": token}))
        expected = await provider.send_message("C01", message)
        original = await _node_channel("slack", config, "C01", message, headers, body, inbound)
        with pytest.raises(RuntimeError, match="HTTP 429") as failure:
            await provider.send_message("C01", message)
        if token in str(failure.value):
            pytest.fail("Slack exposed a private credential in an error", pytrace=False)
        assert original["privateFailure"]
        native_request, original_request = requests[:2]
        if not hmac.compare_digest(native_request.authorization, original_request.authorization):
            pytest.fail("Slack bearer authentication differed across runtimes", pytrace=False)
        assert native_request.target == original_request.target == "/chat.postMessage"
        assert native_request.body == original_request.body
        assert original["receipt"]["messageId"] == expected["messageId"]
        assert original["accepted"] == provider.verify_webhook_signature(headers, body.encode())
        assert original["rejected"] == provider.verify_webhook_signature({}, body.encode())
        parsed = provider.parse_inbound(inbound)
        assert original["inbound"] == {
            "from": parsed["from"], "text": parsed["text"], "thread": parsed.get("thread_id"),
        }
    finally:
        await provider.close()
