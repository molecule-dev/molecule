"""Verify push capture and application-level outbound provider selection."""

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from molecule_api.activity import Activity
from molecule_api.activity_capture import ActivityCapture, setup_activity_capture
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_channel import ChannelCapture
from molecule_api.bonds.capture_sms import SMSCapture
from molecule_api.bonds.capture_webhook import WebhookCapture
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.push_capture import PushCapture
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.emails import EmailMessage, Emails, EmailSendResult
from molecule_api.project import from_environment
from molecule_api.push_notifications import (
    PushDeliveryError,
    PushNotifications,
    VapidConfig,
    VapidKeys,
    send_batch,
)


class FakePush:
    def __init__(self):
        self.sent = []
        self.config = None

    def configure(self, config=None):
        self.config = config

    async def send(self, subscription, payload, options=None):
        self.sent.append((subscription, payload, options))
        if subscription["endpoint"].endswith("/expired"):
            raise PushDeliveryError({"statusCode": 410, "body": "gone", "headers": {}})
        return {"statusCode": 202, "body": uuid4().hex, "headers": {}}

    async def send_many(self, subscriptions, payload, options=None):
        return await send_batch(self.send, subscriptions, payload, options)

    def get_public_key(self):
        return None

    async def fetch_public_key(self):
        return "sample-public"

    def generate_vapid_keys(self):
        return VapidKeys("sample-public", uuid4().hex)


def _subscription(path):
    return {
        "endpoint": f"https://push.example.test/{path}",
        "keys": {"p256dh": uuid4().hex, "auth": uuid4().hex},
    }


async def test_push_capture_preserves_delivery_outcomes_and_omits_subscription_credentials(
    monkeypatch,
):
    monkeypatch.setenv("VAPID_PUBLIC_KEY", "configured-public")
    forward = FakePush()
    records = []

    class Sink:
        async def record(self, event):
            records.append(event)
            raise RuntimeError("Synthetic telemetry failure")

    bonds = BondRegistry()
    activity = Activity(bonds)
    activity.set_sink(Sink())
    push = PushNotifications(bonds)
    assert push.get_provider() is None
    with pytest.raises(LookupError, match="No push notification provider"):
        push.get_public_key()
    push.set_provider(PushCapture(activity=activity))
    assert push.has_provider() and await push.fetch_public_key() == "configured-public"
    with pytest.raises(RuntimeError, match="cannot generate VAPID keys"):
        push.generate_vapid_keys()
    path, credential = uuid4().hex, uuid4().hex
    first, expired = _subscription(path), _subscription("expired")
    payload = {
        "title": "News",
        "options": {"data": {"clientSecret": credential, "tag": "updates"}},
    }
    options = {"ttl": 0, "topic": "updates"}
    assert (await push.send(first, payload, options))["statusCode"] == 201
    assert not forward.sent
    push.set_provider(PushCapture(forward, activity=activity))
    config = VapidConfig(
        public_key="sample-public", private_key=uuid4().hex, email="push@example.test"
    )
    push.configure(config)
    assert forward.config is config
    assert await push.fetch_public_key() == "sample-public"
    assert push.generate_vapid_keys().public_key == "sample-public"
    result = await push.send_many([expired, first], payload, options)
    assert result[0]["error"].status_code == 410
    assert result[1]["result"]["statusCode"] == 202
    assert [event["status"] for event in records] == ["captured", "failed", "sent"]
    assert records[0]["payload"]["options"] == options
    assert records[0]["recipient"] == "push.example.test"
    if any(
        value in repr(records)
        for value in (path, credential, first["keys"]["auth"], first["keys"]["p256dh"])
    ):
        raise AssertionError(
            "A subscription capability appeared in recorded push activity"
        )


@pytest.mark.parametrize("tee", [False, True])
async def test_configured_activity_capture_wraps_only_bonded_outbound_roles(
    monkeypatch, tee
):
    calls, events = [], []

    class Sink:
        def __init__(self, *, url=None):
            pass

        async def record(self, event):
            events.append(event)

    class SandboxProvider:
        name = "sandbox"

        async def send_mail(self, message):
            calls.append("email")
            return EmailSendResult(message.to, message_id="delivered")

        async def send(self, to, message, options=None):
            calls.append("sms")
            return {"id": "sent", "status": "sent", "to": to}

        async def send_bulk(self, messages):
            return {"results": [], "total": 0, "successful": 0, "failed": 0}

        async def get_status(self, message_id):
            return {"id": message_id, "status": "sent"}

        async def register(self, url, events, options=None):
            return None

        async def unregister(self, webhook_id):
            pass

        async def dispatch(self, name, payload):
            calls.append("webhook")
            return []

        async def list(self):
            return []

        async def get_delivery_log(self, webhook_id, options=None):
            return []

        async def retry(self, delivery_id):
            pass

        async def send_message(self, to, message):
            calls.append("channel")
            return {"messageId": "delivered", "deliveredAt": datetime.now(UTC)}

        def verify_webhook_signature(self, headers, body):
            return True

        def parse_inbound(self, payload):
            return {
                "from": "test",
                "channel": self.name,
                "receivedAt": datetime.now(UTC),
                "payload": payload,
            }

        def list_supported_features(self):
            return {"text": True}

    monkeypatch.setattr("molecule_api.activity_capture.HttpActivity", Sink)
    monkeypatch.delenv("MOLECULE_ACTIVITY_URL", raising=False)
    untouched = BondRegistry()
    setup_activity_capture(untouched)
    assert not Activity(untouched).has_sink()
    monkeypatch.setenv("MOLECULE_ACTIVITY_URL", "http://127.0.0.1/capture")
    monkeypatch.setenv("MOLECULE_ACTIVITY_MODE", "tee" if tee else "capture")
    provider = SandboxProvider()
    push = FakePush()
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        providers={
            "email": provider,
            "sms": provider,
            "webhook": provider,
            "push-notifications": push,
            "channel": provider,
            "activity-capture": ActivityCapture(),
        },
        named_providers={"channel": {"sandbox": provider}},
    )
    bonds = app.state.bonds
    channel = bonds.get("channel", "sandbox")
    assert (
        isinstance(channel, ChannelCapture)
        and channel.name == "sandbox"
        and channel is bonds.get("channel")
    )
    assert isinstance(bonds.get("webhook"), WebhookCapture)
    assert isinstance(bonds.get("sms"), SMSCapture)
    assert isinstance(bonds.get("email"), EmailCapture)
    assert isinstance(bonds.get("push-notifications"), PushCapture)
    setup_activity_capture(bonds)
    assert bonds.get("channel", "sandbox") is channel
    await Emails(bonds).send_mail(
        EmailMessage("sender@example.test", ("recipient@example.test",), "Fixture")
    )
    await bonds.get("sms").send("+15550100000", "Sample SMS")
    await bonds.get("webhook").dispatch("custom.event", {"example": True})
    await channel.send_message("receiver", {"text": "Sample channel"})
    await PushNotifications(bonds).send(
        _subscription("fixture"), {"title": "Sample push"}
    )
    assert calls == (["email", "sms", "webhook", "channel"] if tee else [])
    assert len(push.sent) == int(tee)
    event_types = {event["type"] for event in events}
    assert event_types == {"email", "sms", "webhook", "channel", "push"}
    assert {event["status"] for event in events} == ({"sent"} if tee else {"captured"})
