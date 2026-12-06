"""SMS capture and vendor REST contracts against a loopback receiver."""

import asyncio
import base64
import hmac
import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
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


@pytest.fixture
async def sms_server():
    requests = []
    responses = asyncio.Queue()

    async def accept(reader, writer):
        try:
            fields = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = fields[0].split(" ", 2)
            headers = dict(line.split(": ", 1) for line in fields[1:] if line)
            payload = await reader.readexactly(int(headers.get("Content-Length", 0)))
            requests.append(
                Request(
                    method,
                    path,
                    headers.get("Authorization", ""),
                    parse_qs(payload.decode()),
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
async def test_twilio_form_scheduling_bulk_and_status(sms_server):
    endpoint, requests, responses = sms_server
    fixture_account = "AC" + uuid4().hex
    fixture_token = uuid4().hex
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
            "SendAt": ["2099-03-05T06:30:00.000Z"],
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
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_vonage_authenticated_form_receipts_and_rejections(sms_server):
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
        assert request.form == {
            "to": [recipient],
            "from": ["Alerts"],
            "text": ["sample"],
            "callback": ["https://example.test/status"],
            "status-report-req": ["true"],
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


@pytest.mark.asyncio
async def test_missing_sms_credentials_fail_on_first_use_without_an_http_call():
    for provider, setting in [
        (TwilioSMS(), "TWILIO_ACCOUNT_SID"),
        (VonageSMS(), "VONAGE_API_KEY"),
    ]:
        try:
            with pytest.raises(RuntimeError, match=setting):
                await provider.send("+15550100001", "not delivered")
        finally:
            await provider.close()
