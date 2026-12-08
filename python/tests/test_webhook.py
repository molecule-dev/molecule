"""Webhook capture, signed HTTP, queued retries, and destination checks."""

import asyncio
import hmac
import json
import os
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


@pytest.mark.parametrize("queued", [False, True])
async def test_original_webhook_signature_and_delivery_receipts(
    queued, receiver, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_EXPRESS_SERVER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original webhook dependencies are required")
    url, requests, statuses = receiver
    signing_input = uuid4().hex
    event = "fixture.posted"
    payload = {
        "10": 1e21,
        "2": 1e-6,
        "whole": 1.0,
        "rounded": 2**53 + 1,
        "utf16": "\ud800",
        "emoji": "🙂",
    }
    options = {
        "secret": signing_input,
        "retryCount": 1,
        "headers": {"x-fixture": "yes"},
    }
    original = await run_original_provider(
        f"bonds/webhook/{'queue' if queued else 'http'}",
        """
        const {createHmac} = await import('node:crypto');
        const {setTimeout:wait} = await import('node:timers/promises');
        const exchanges = [];
        const outcomes = [503, 200, 200];
        globalThis.fetch = async (_url, init) => {
          const headers = new Headers(init.headers);
          exchanges.push({
            body: init.body, event:headers.get('x-webhook-event'), extra:headers.get('x-fixture'),
            signed:headers.get('x-fixture-signature') === createHmac('sha256', data.options.secret).update(init.body).digest('hex'),
            manual:init.redirect === 'manual',
          });
          return new Response(null, {status:outcomes.shift()});
        };
        const hook = provider.createProvider({
          maxRetries:5, retryCount:2, retryDelay:0, baseDelay:0, concurrency:1,
          signatureHeader:'x-fixture-signature',
        });
        const registration = await hook.register('https://receiver.example.test/events', [data.event], data.options);
        const single = async receipt => {
          for (let attempt=0; attempt<100; attempt++) {
            const final = (await hook.getDeliveryLog(registration.id)).find(item=>item.id===receipt.deliveryId);
            if (final) return [final.status,final.success];
            await wait(5);
          }
          throw new Error('The local fixture did not record its delivery');
        };
        const unrelated = await hook.dispatch('ignored', {});
        const [first] = await hook.dispatch(data.event,data.payload);
        const final = await single(first);
        const retry = await hook.retry(first.deliveryId);
        const retried = await single(retry);
        const before = (await hook.list()).length;
        await hook.unregister(registration.id);
        console.log(JSON.stringify({
          exchanges, unrelated, first:[first.status,first.success], final,
          retry:[retry.status,retry.success], retried, before, after:(await hook.list()).length,
        }));
        """,
        {"options": options, "event": event, "payload": payload},
        fixtures=(fixture,),
    )
    for status in (503, 200, 200):
        statuses.put_nowait(status)
    transport = StubTransport()
    binding = (
        QueuedWebhooks(
            base_delay=0,
            concurrency=1,
            signature_header="x-fixture-signature",
            transport=transport,
        )
        if queued
        else HttpWebhooks(
            retry_delay=0, signature_header="x-fixture-signature", transport=transport
        )
    )
    try:
        registered = await binding.register(url, [event], options)

        async def final(receipt):
            if isinstance(binding, QueuedWebhooks):
                await asyncio.wait_for(binding.drain(), 2)
            delivery = next(
                item
                for item in await binding.get_delivery_log(registered.id)
                if item.id == receipt["deliveryId"]
            )
            return [delivery.status, delivery.success]

        unrelated = await binding.dispatch("ignored", {})
        [first] = await binding.dispatch(event, payload)
        result = await final(first)
        retry = await binding.retry(first["deliveryId"])
        retried = await final(retry)
        before = len(await binding.list())
        await binding.unregister(registered.id)
        assert {
            "exchanges": [
                {
                    "body": body.decode(),
                    "event": headers["x-webhook-event"],
                    "extra": headers["x-fixture"],
                    "manual": True,
                    "signed": hmac.compare_digest(
                        headers["x-fixture-signature"],
                        hmac.new(signing_input.encode(), body, "sha256").hexdigest(),
                    ),
                }
                for headers, body in requests
            ],
            "unrelated": unrelated,
            "first": [first["status"], first["success"]],
            "final": result,
            "retry": [retry["status"], retry["success"]],
            "retried": retried,
            "before": before,
            "after": len(await binding.list()),
        } == original
    finally:
        await binding.close()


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


async def test_queued_unregistration_stops_pending_retries():
    in_flight = asyncio.Event()
    response_ready = asyncio.Event()
    calls = []

    class RemovedTransport:
        async def post(self, _url, _body, _headers, _timeout):
            calls.append("first")
            in_flight.set()
            await response_ready.wait()
            return 503

        async def close(self):
            pass

    binding = QueuedWebhooks(base_delay=0, concurrency=1, transport=RemovedTransport())
    try:
        hook = await binding.register(
            "https://receiver.example.test/events", ["fixture"]
        )
        [receipt] = await binding.dispatch("fixture", {})
        await asyncio.wait_for(in_flight.wait(), 2)
        await binding.unregister(hook.id)
        response_ready.set()
        await asyncio.wait_for(binding.drain(), 2)
        [final] = await binding.get_delivery_log(hook.id)
        assert final.id == receipt["deliveryId"]
        assert final.status == 0 and not final.success and calls == ["first"]
    finally:
        await binding.close()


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
