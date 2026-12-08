"""SMS capture and vendor REST contracts against a loopback receiver."""

import asyncio
import base64
import hmac
import json
import os
import shutil
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import parse_qs
from uuid import uuid4

import pytest
from molecule_api.activity import Activity
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_sms import SMSCapture
from molecule_api.bonds.twilio_sms import TwilioSMS
from molecule_api.bonds.vonage_sms import VonageSMS
from molecule_api.sms import SMS


@dataclass
class Request:
    method: str
    path: str = field(repr=False)
    auth: str = field(repr=False)
    form: dict[str, list[str]] = field(repr=False)
    json_body: dict | None = field(default=None, repr=False)


@pytest.fixture
async def sms_server():
    requests = []
    responses = asyncio.Queue()

    async def accept(reader, writer):
        try:
            fields = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = fields[0].split(" ", 2)
            headers = {
                name.lower(): value
                for name, value in (line.split(": ", 1) for line in fields[1:] if line)
            }
            payload = await reader.readexactly(int(headers.get("content-length", 0)))
            is_json = headers.get("content-type", "").startswith("application/json")
            requests.append(
                Request(
                    method,
                    path,
                    headers.get("authorization", ""),
                    {} if is_json else parse_qs(payload.decode()),
                    json.loads(payload) if is_json else None,
                )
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


def uses_basic_auth(request, user, password):
    expected = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    return hmac.compare_digest(request.auth, expected)


@pytest.mark.asyncio
async def test_sms_registry_and_capture_intercept_and_forwarding():
    events = []

    class Sink:
        async def record(self, event):
            events.append(event)
            raise RuntimeError("stub sink failure")

    class Alternate(SMSCapture):
        async def send(self, to, message, options=None):
            if message == "throw":
                raise RuntimeError("stub provider refused delivery")
            return {
                "id": uuid4().hex,
                "status": "failed" if message == "reject" else "sent",
                "to": to,
            }

    bonds = BondRegistry()
    activity = Activity(bonds)
    activity.set_sink(Sink())
    sms = SMS(bonds)
    assert not sms.has_provider()
    sms.set_provider(SMSCapture(activity=activity))
    recipient = "+15550100000"
    sent = await sms.send(recipient, "capture")
    assert sms.has_provider() and sent["id"].startswith("captured-")
    assert await sms.get_status(sent["id"]) == {"id": sent["id"], "status": "sent"}
    assert events[0]["status"] == "captured" and events[0]["recipient"] == recipient

    sms.set_provider(SMSCapture(Alternate(), activity=activity))
    batch = await sms.send_bulk(
        [{"to": recipient, "message": message} for message in ("throw", "ok", "reject")]
    )
    assert batch["total"] == 3 and batch["successful"] == 1 and batch["failed"] == 2
    assert [item["status"] for item in batch["results"]] == ["failed", "sent", "failed"]
    assert [event["status"] for event in events] == [
        "captured",
        "failed",
        "sent",
        "failed",
    ]


@pytest.mark.asyncio
async def test_twilio_form_scheduling_bulk_and_status(sms_server, caplog):
    endpoint, requests, responses = sms_server
    fixture_account = "AC" + uuid4().hex
    fixture_token = uuid4().hex
    caplog.set_level("DEBUG", logger="httpcore")
    caplog.set_level("INFO", logger="httpx")
    provider = TwilioSMS(
        fixture_account, fixture_token, "+15550100000", endpoint=endpoint
    )
    recipient = "+15550100001"
    callback = "https://example.test/status"
    try:
        responses.put_nowait(
            (201, {"sid": "scheduled", "status": "scheduled", "to": recipient})
        )
        scheduled = await provider.send(
            recipient,
            "a booked message",
            {
                "scheduledAt": datetime(2099, 3, 5, 6, 30, tzinfo=UTC),
                "callbackUrl": callback,
            },
        )
        assert scheduled == {"id": "scheduled", "status": "queued", "to": recipient}
        [request] = requests
        assert request.method == "POST" and request.path.endswith("/Messages.json")
        assert uses_basic_auth(request, fixture_account, fixture_token)
        assert request.form == {
            "To": [recipient],
            "From": ["+15550100000"],
            "Body": ["a booked message"],
            "SendAt": ["2099-03-05T06:30:00Z"],
            "ScheduleType": ["fixed"],
            "StatusCallback": [callback],
        }

        responses.put_nowait(
            (
                200,
                {
                    "sid": "scheduled",
                    "status": "read",
                    "date_updated": "Sat, 05 Mar 2099 06:35:00 +0000",
                },
            )
        )
        report = await provider.get_status("scheduled")
        assert report["status"] == "delivered" and report["deliveredAt"].minute == 35
        responses.put_nowait(
            (
                200,
                {
                    "sid": "canceled",
                    "status": "canceled",
                    "date_updated": "Sat, 05 Mar 2099 06:35:00 +0000",
                },
            )
        )
        report = await provider.get_status("canceled")
        assert report["status"] == "failed" and "deliveredAt" not in report

        responses.put_nowait((400, {"message": "private vendor response"}))
        responses.put_nowait((201, {"sid": "sent", "status": "sent", "to": recipient}))
        batch = await provider.send_bulk(
            [{"to": recipient, "message": "one"}, {"to": recipient, "message": "two"}]
        )
        assert batch["failed"] == 1 and batch["successful"] == 1
        leaked = fixture_account in caplog.text or fixture_token in caplog.text
        assert not leaked
    finally:
        await provider.close()


async def test_twilio_sdk_wire_contract_matches_original_typescript(sms_server):
    node = shutil.which("node")
    js_directory = os.getenv("MOLECULE_TEST_TWILIO_JS_DIR")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/sms/twilio/src/provider.ts"
    )
    if not node or not js_directory or not source.is_file():
        pytest.skip("Node and the pinned Twilio SDK are required")
    sdk = Path(js_directory).resolve()
    package = sdk / "node_modules/twilio/package.json"
    if not package.is_file() or json.loads(package.read_text())["version"] != "6.2.0":
        pytest.skip("Expected Twilio SDK version 6.2.0")

    endpoint, requests, responses = sms_server
    account, token = "AC" + uuid4().hex, uuid4().hex
    sender, recipient = "+15550100000", "+15550100001"
    callback = "https://example.test/status"
    sample_responses = (
        (201, {"sid": "scheduled", "status": "scheduled", "to": recipient}),
        (
            200,
            {
                "sid": "scheduled",
                "status": "read",
                "date_updated": "Sat, 05 Mar 2099 06:35:00 +0000",
            },
        ),
        (400, {"message": "Fixture rejected", "code": 21610}),
        (201, {"sid": "sent", "status": "sent", "to": recipient}),
    )
    for response in sample_responses:
        responses.put_nowait(response)
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        import { createRequire, registerHooks } from 'node:module';
        const [source, sdk] = process.argv.slice(1);
        const { account, token, endpoint, sender, recipient, callback } =
          JSON.parse(readFileSync(0, 'utf8'));
        const twilio = createRequire(new URL('package.json', sdk))('twilio');
        const requestClient = new twilio.RequestClient();
        globalThis.makeTwilio = (sid, authToken) => twilio(sid, authToken, {
          httpClient: {
            request(options) {
              const url = new URL(options.uri);
              return requestClient.request({ ...options, uri: endpoint + url.pathname + url.search });
            }
          },
        });
        const stubs = {
          'twilio': 'export default (...args) => globalThis.makeTwilio(...args);',
          './secrets.js': 'export {};',
          '@molecule/api-logger': 'export const logger = { warn() {} };',
        };
        registerHooks({
          resolve(specifier, context, next) {
            return stubs[specifier] ? {
              shortCircuit: true,
              url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]),
            } : next(specifier, context);
          },
        });
        const { createProvider } = await import(source);
        const provider = createProvider({ accountSid: account, authToken: token, defaultFrom: sender });
        const result = await provider.send(recipient, 'scheduled fixture', {
          scheduledAt: new Date('2099-03-05T06:30:00.000Z'), callbackUrl: callback,
        });
        const status = await provider.getStatus('scheduled');
        const batch = await provider.sendBulk([
          { to: recipient, message: 'first' }, { to: recipient, message: 'second' },
        ]);
        console.log(JSON.stringify({ result, status, batch }));
        """,
        source.as_uri(),
        sdk.as_uri() + "/",
        env={"NO_PROXY": "127.0.0.1"},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    output, _ = await asyncio.wait_for(
        process.communicate(
            json.dumps(
                {
                    "account": account,
                    "token": token,
                    "endpoint": endpoint,
                    "sender": sender,
                    "recipient": recipient,
                    "callback": callback,
                }
            ).encode()
        ),
        15,
    )
    assert process.returncode == 0
    typescript_requests = list(requests)
    requests.clear()
    for response in sample_responses:
        responses.put_nowait(response)
    provider = TwilioSMS(account, token, sender, endpoint=endpoint)
    try:
        result = await provider.send(
            recipient,
            "scheduled fixture",
            {
                "scheduledAt": datetime(2099, 3, 5, 6, 30, tzinfo=UTC),
                "callbackUrl": callback,
            },
        )
        status = await provider.get_status("scheduled")
        assert isinstance(status["deliveredAt"], datetime)
        normalized = {
            **status,
            "deliveredAt": status["deliveredAt"]
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }
        batch = await provider.send_bulk(
            [
                {"to": recipient, "message": "first"},
                {"to": recipient, "message": "second"},
            ]
        )
    finally:
        await provider.close()
    assert all(
        uses_basic_auth(request, account, token)
        for request in requests + typescript_requests
    )

    def wire(items):
        return [
            (item.method, item.path.replace(account, "[account]"), item.form)
            for item in items
        ]

    assert wire(requests) == wire(typescript_requests)
    assert {"result": result, "status": normalized, "batch": batch} == json.loads(
        output
    )


@pytest.mark.asyncio
async def test_vonage_authenticated_json_receipts_and_rejections(sms_server):
    endpoint, requests, responses = sms_server
    fixture_key, fixture_secret = uuid4().hex, uuid4().hex
    provider = VonageSMS(fixture_key, fixture_secret, "Alerts", endpoint=endpoint)
    recipient = "+15550100001"
    try:
        with pytest.raises(ValueError, match="requires a job scheduler"):
            await provider.send(recipient, "later", {"scheduledAt": datetime.now(UTC)})
        assert requests == []
        responses.put_nowait(
            (200, {"messages": [{"status": "0", "message-id": "new"}]})
        )
        sent = await provider.send(
            recipient, "sample", {"callbackUrl": "https://example.test/status"}
        )
        assert sent == {"id": "new", "status": "queued", "to": recipient}
        [request] = requests
        assert request.method == "POST" and request.path == "/sms/json"
        assert uses_basic_auth(request, fixture_key, fixture_secret)
        assert request.json_body == {
            "to": recipient,
            "from": "Alerts",
            "text": "sample",
            "callback": "https://example.test/status",
            "status-report-req": True,
        }
        responses.put_nowait(
            (
                200,
                {
                    "messages": [
                        {"status": "29", "error-text": "private vendor response"}
                    ]
                },
            )
        )
        with pytest.raises(
            RuntimeError, match=r"^Vonage rejected the SMS \(code 29\)\.$"
        ):
            await provider.send(recipient, "sample")
        with pytest.raises(NotImplementedError, match="callbackUrl"):
            await provider.get_status("new")
    finally:
        await provider.close()


async def test_vonage_sdk_wire_contract_matches_original_typescript(
    sms_server, run_original_provider
):
    fixtures = os.getenv("MOLECULE_TEST_VONAGE_JS_DIR")
    if not fixtures:
        pytest.skip("The pinned Vonage SDK fixture is required")
    endpoint, requests, responses = sms_server
    key, secret = uuid4().hex, uuid4().hex
    recipient = "+15550100001"
    messages = [
        {
            "to": recipient,
            "message": "One & two ☀",
            "options": {"callbackUrl": "https://example.test/status"},
        },
        {"to": recipient, "message": "Partially delivered"},
        {"to": recipient, "message": "Different sender", "options": {"from": "Other"}},
    ]
    replies = [
        {"message-count": "1", "messages": [{"status": "0", "message-id": "first"}]},
        {
            "message-count": "2",
            "messages": [
                {"status": "0", "message-id": "partly"},
                {"status": "29", "error-text": "Fixture rejected this part"},
            ],
        },
        {
            "message-count": "1",
            "messages": [
                {"status": "0", "message-id": "last", "to": "15550100001"},
            ],
        },
    ]
    for response in replies:
        responses.put_nowait((200, response))
    reference = await run_original_provider(
        "bonds/sms/vonage",
        """
        const fetch = globalThis.fetch;
        globalThis.fetch = (input, options) => {
          const url = new URL(input);
          if (url.hostname !== 'rest.nexmo.com' || url.pathname !== '/sms/json') {
            throw new Error('Unexpected Vonage test hostname or path');
          }
          return fetch(data.endpoint + url.pathname, options);
        };
        const subject = provider.createProvider({
          apiKey: data.key, apiSecret: data.secret, defaultFrom: 'Alerts',
        });
        process.stdout.write(JSON.stringify(await subject.sendBulk(data.messages)));
        """,
        {"endpoint": endpoint, "key": key, "secret": secret, "messages": messages},
        fixtures=(fixtures,),
    )
    original = requests.copy()
    requests.clear()
    for response in replies:
        responses.put_nowait((200, response))
    provider = VonageSMS(key, secret, "Alerts", endpoint=endpoint)
    try:
        assert await provider.send_bulk(messages) == reference
        assert len(original) == len(requests) == 3
        for sdk, actual in zip(original, requests, strict=True):
            assert sdk.method == actual.method == "POST"
            assert sdk.path == actual.path == "/sms/json"
            assert uses_basic_auth(sdk, key, secret) and uses_basic_auth(
                actual, key, secret
            )
            assert sdk.json_body == actual.json_body
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_missing_sms_credentials_fail_on_first_use_without_an_http_call():
    for provider, setting in [
        (TwilioSMS(account_sid=""), "TWILIO_ACCOUNT_SID"),
        (VonageSMS(api_key=""), "VONAGE_API_KEY"),
    ]:
        try:
            with pytest.raises(RuntimeError, match=setting):
                await provider.send("+15550100001", "not delivered")
        finally:
            await provider.close()
