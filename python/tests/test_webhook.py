"""Webhook capture, signed HTTP, queued retries, and destination checks."""

import asyncio
import hmac
import json
import socket
from collections.abc import Mapping
from uuid import uuid4

import httpcore
import httpx
import pytest

from molecule_api.activity import Activity
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_webhook import WebhookCapture
from molecule_api.bonds.http_webhook import HttpWebhooks
from molecule_api.bonds.queue_webhook import QueuedWebhooks
from molecule_api.bonds.webhook_transport import PublicWebhookTransport, _PublicNetwork
from molecule_api.webhook import Webhooks


class StubTransport:
    def __init__(self) -> None:
        self.client = httpx.AsyncClient(trust_env=False, follow_redirects=False)

    async def post(
        self, url: str, body: bytes, headers: Mapping[str, str], timeout: float
    ) -> int:
        return (
            await self.client.post(url, content=body, headers=headers, timeout=timeout)
        ).status_code

    async def close(self) -> None:
        await self.client.aclose()


@pytest.fixture
async def receiver():
    requests = []
    statuses = asyncio.Queue()

    async def handle(reader, writer):
        try:
            fields = (await reader.readuntil(b"\r\n\r\n")).decode("ascii").split("\r\n")
            headers = dict(line.lower().split(": ", 1) for line in fields[1:] if line)
            body = await reader.readexactly(int(headers["content-length"]))
            requests.append((headers, body))
            status = 200 if statuses.empty() else statuses.get_nowait()
            redirect = "Location: /redirected\r\n" if status == 302 else ""
            writer.write(
                f"HTTP/1.1 {status} Stub\r\n{redirect}Content-Length: 0\r\nConnection: close\r\n\r\n".encode()
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/events"
    async with server:
        yield url, requests, statuses


@pytest.mark.asyncio
async def test_capture_records_events_and_preserves_a_forwarded_outcome(receiver):
    events = []

    class Sink:
        async def record(self, event):
            events.append(event)
            raise RuntimeError("stub sink failure")

    bonds = BondRegistry()
    Activity(bonds).set_sink(Sink())
    capture = WebhookCapture(activity=Activity(bonds))
    webhooks = Webhooks(bonds)
    assert not webhooks.has_provider()
    webhooks.set_provider(capture)
    url, requests, _ = receiver
    registration = await webhooks.register(url, ["example"])
    assert registration.id.startswith("captured-") and registration.secret == ""
    assert await webhooks.list() == []
    [receipt] = await webhooks.dispatch("example", {"item": 1})
    assert receipt["success"] and await webhooks.get_delivery_log(registration.id) == []
    assert not requests
    assert (
        events[0]["status"] == "captured" and events[0]["payload"]["event"] == "example"
    )

    real = HttpWebhooks(transport=StubTransport())
    try:
        webhooks.set_provider(WebhookCapture(real, activity=Activity(bonds)))
        registered = await webhooks.register(url, ["example"])
        assert await webhooks.list() == [registered]
        [delivered] = await webhooks.dispatch("example", {})
        assert delivered["success"] and len(requests) == 1
        assert events[-1]["status"] == "sent" and events[-1]["result"] == [delivered]
        await webhooks.unregister(registered.id)
        with pytest.raises(LookupError, match="no longer exists"):
            await webhooks.retry(delivered["deliveryId"])
    finally:
        await real.close()

    class BrokenProvider(WebhookCapture):
        async def dispatch(self, event, payload):
            raise RuntimeError("stub provider failed")

    webhooks.set_provider(WebhookCapture(BrokenProvider(), activity=Activity(bonds)))
    with pytest.raises(RuntimeError, match="stub provider failed"):
        await webhooks.dispatch("example", {})
    assert events[-1]["status"] == "failed" and events[-1]["result"] == {
        "error": "RuntimeError"
    }


@pytest.mark.asyncio
async def test_http_signed_delivery_retries_and_pagination(receiver):
    url, requests, statuses = receiver
    statuses.put_nowait(502)
    key = uuid4().hex
    provider = HttpWebhooks(retry_delay=0, transport=StubTransport())
    try:
        registration = await provider.register(
            url,
            ["podcast.published"],
            {
                "secret": key,
                "retryCount": 1,
                "headers": {"x-extra": "unit", "X-Webhook-Delivery-Id": "ignored"},
            },
        )
        assert key not in repr(registration)
        assert await provider.dispatch("unsubscribed", {}) == []
        [sent] = await provider.dispatch("podcast.published", {"title": "Töö"})
        assert sent["success"] and sent["status"] == 200 and len(requests) == 2
        for headers, body in requests:
            assert headers["x-webhook-event"] == "podcast.published"
            assert headers["x-extra"] == "unit"
            assert (
                headers["x-webhook-signature"]
                == hmac.new(key.encode(), body, "sha256").hexdigest()
            )
            assert json.loads(body) == {"title": "Töö"}
        delivery_key = requests[0][0]["x-webhook-delivery-id"]
        assert delivery_key not in {"ignored", sent["deliveryId"]}
        assert requests[1][0]["x-webhook-delivery-id"] == delivery_key
        [failed] = await provider.get_delivery_log(
            registration.id, {"offset": 1, "limit": 1}
        )
        assert failed.status == 502 and not failed.success
        retried = await provider.retry(failed.id)
        assert (
            retried["success"]
            and requests[-1][0]["x-webhook-delivery-id"] == delivery_key
        )
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_queued_webhook_acceptance_and_real_final_status(receiver):
    url, requests, statuses = receiver
    provider = QueuedWebhooks(base_delay=0, concurrency=1, transport=StubTransport())
    try:
        registration = await provider.register(url, ["queued"], {"retryCount": 1})
        statuses.put_nowait(502)
        statuses.put_nowait(503)
        [accepted] = await provider.dispatch("queued", {"test": 1})
        assert accepted["status"] == 202 and accepted["success"]
        assert await provider.get_delivery_log(registration.id) == []
        await asyncio.wait_for(provider.drain(), timeout=2)
        [failure] = await provider.get_delivery_log(registration.id)
        assert (
            failure.id == accepted["deliveryId"]
            and failure.status == 503
            and not failure.success
        )
        assert (
            len(requests) == 2 and requests[0][0]["x-webhook-delivery-id"] == failure.id
        )
        retry = await provider.retry(failure.id)
        assert retry["status"] == 202 and retry["deliveryId"] != failure.id
        await asyncio.wait_for(provider.drain(), timeout=2)
        [good, old] = await provider.get_delivery_log(registration.id)
        assert good.success and good.id == retry["deliveryId"] and old == failure
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_public_transport_blocks_loopback_and_holds_the_checked_dns_result(
    receiver, monkeypatch
):
    url, requests, _ = receiver
    transport = PublicWebhookTransport()
    try:
        with pytest.raises(ValueError, match="non-public"):
            await transport.post(url, b"{}", {}, 1)
        assert not requests
        with pytest.raises(ValueError, match="absolute HTTP or HTTPS"):
            await transport.post("file:///local-path", b"{}", {}, 1)
    finally:
        await transport.close()

    loop = asyncio.get_running_loop()
    resolved = []
    connected = []
    addresses = ["8.8.8.8"]

    async def resolve(host, port, *, type):
        resolved.append(host)
        return [(socket.AF_INET, type, 0, "", (address, port)) for address in addresses]

    async def connect(_backend, host, port, *_args):
        connected.append((host, port))
        return object()

    monkeypatch.setattr(loop, "getaddrinfo", resolve)
    monkeypatch.setattr(httpcore.AnyIOBackend, "connect_tcp", connect)
    backend = _PublicNetwork()
    await backend.connect_tcp("example.com", 443)
    assert resolved == ["example.com"] and connected == [("8.8.8.8", 443)]
    addresses.append("127.0.0.1")
    with pytest.raises(ValueError, match="non-public"):
        await backend.connect_tcp("example.com", 443)
    assert len(connected) == 1


@pytest.mark.asyncio
async def test_public_transport_preserves_origin_and_returns_redirect(
    receiver, monkeypatch
):
    url, requests, statuses = receiver
    port = httpx.URL(url).port
    statuses.put_nowait(302)
    loop = asyncio.get_running_loop()
    real_lookup = loop.getaddrinfo
    real_connect = httpcore.AnyIOBackend.connect_tcp

    async def resolve(host, port, **kwargs):
        if host == "receiver.example":
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("8.8.8.8", port))]
        return await real_lookup(host, port, **kwargs)

    async def connect(backend, host, port, *args):
        assert host == "8.8.8.8"
        return await real_connect(backend, "127.0.0.1", port, *args)

    monkeypatch.setattr(loop, "getaddrinfo", resolve)
    monkeypatch.setattr(httpcore.AnyIOBackend, "connect_tcp", connect)
    transport = PublicWebhookTransport()
    try:
        status = await transport.post(
            f"http://receiver.example:{port}/events", b"{}", {}, 1
        )
        assert status == 302
        [request] = requests
        assert request[0]["host"] == f"receiver.example:{port}"
    finally:
        await transport.close()
