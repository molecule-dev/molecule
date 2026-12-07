"""Check app-scoped realtime contracts over local WebSocket and SSE connections."""

import asyncio
import json
import socket
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
import pytest
import uvicorn

from molecule_api.bond import BondRegistry
from molecule_api.bonds.realtime_hub import ConnectedClient, RealtimeHub
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.sse_realtime import SSERealtime
from molecule_api.bonds.websocket_realtime import WebSocketRealtime
from molecule_api.realtime import Realtime
from molecule_api.server import create_app


def _bonds():
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    return bonds


@asynccontextmanager
async def _serve(app):
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(
        uvicorn.Config(
            app,
            access_log=False,
            log_config=None,
            lifespan="on",
            timeout_graceful_shutdown=2,
        )
    )
    task = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                if task.done():
                    task.result()
                    raise RuntimeError("Realtime test server did not start")
                await asyncio.sleep(0.01)
        yield port
    finally:
        server.should_exit = True
        try:
            await asyncio.wait_for(task, timeout=10)
        finally:
            listener.close()


async def test_realtime_bond_buffers_handlers_and_keeps_rooms_app_local():
    bonds, other = _bonds(), _bonds()
    realtime, isolated = Realtime(bonds), Realtime(other)
    connected = []
    frames = []
    messages = []
    disconnects = []
    realtime.on_connection(
        lambda identifier, metadata: connected.append((identifier, metadata))
    )
    realtime.on_disconnection(
        lambda identifier, reason: disconnects.append((identifier, reason))
    )
    Realtime(bonds).on_message(lambda *event: messages.append(event))
    Realtime(bonds).on_join_request(lambda request: request["room"] == "allowed")
    provider = RealtimeHub()
    bonds.bond("realtime", provider)
    assert realtime.get_provider() is provider
    assert not isolated.has_provider()
    with pytest.raises(LookupError, match="unavailable"):
        await isolated.get_rooms()

    async def send(event, data):
        frames.append((event, data))

    async def close():
        frames.append(("closed", None))

    identifier = await provider.connect(
        ConnectedClient(send, close, {}, {}), address="loopback"
    )
    assert connected == [(identifier, {"remoteAddress": "loopback"})]
    room = await realtime.create_room(
        "managed", {"maxClients": 1, "metadata": {"group": "test"}}
    )
    await realtime.join_room(room["id"], identifier)
    await realtime.join_room(room["id"], identifier)
    with pytest.raises(ValueError, match="full"):
        await realtime.join_room(room["id"], "extra")
    assert (await realtime.get_presence(room["id"]))[0]["clientId"] == identifier
    await realtime.broadcast(room["id"], "change", {"item": 5})
    assert frames.pop() == ("change", {"item": 5})
    await realtime.send_to(identifier, "private", {"item": 6})
    assert frames.pop() == ("private", {"item": 6})
    await provider.join_by_name(identifier, "private")
    assert frames.pop()[0] == "molecule:join-denied"
    await provider.join_by_name(identifier, "allowed")
    assert [frame[0] for frame in frames] == ["molecule:joined", "molecule:presence"]
    await provider.receive(
        identifier,
        {
            "event": "molecule:room-send",
            "data": {"room": "allowed", "event": "test", "data": 1},
        },
    )
    assert messages == [("allowed", identifier, "test", 1)]
    await realtime.leave_room(room["id"], identifier)
    assert [room["name"] for room in await realtime.get_rooms()] == ["allowed"]
    await realtime.close()
    await realtime.close()
    assert frames[-1] == ("closed", None)
    assert disconnects == [(identifier, "provider closed")]
    assert await realtime.get_rooms() == []


async def _receive(socket_):
    return json.loads(await asyncio.wait_for(socket_.recv(), timeout=4))


async def test_live_websocket_join_guard_presence_and_application_events():
    websocket = pytest.importorskip("websockets.asyncio.client")
    bonds = _bonds()
    realtime = Realtime(bonds)
    events: asyncio.Queue = asyncio.Queue()
    received_guards = []

    async def allow(request):
        received_guards.append((request["room"], request["headers"].get("x-tenant")))
        if request["room"] == "failed":
            raise RuntimeError("Unpublished guard detail")
        return request["room"] == "room-1" and request["auth"].get("tenant") == "demo"

    realtime.on_join_request(allow)
    realtime.on_join_request(
        lambda request: request["headers"].get("x-tenant") == "demo"
    )
    realtime.on_message(lambda *event: events.put_nowait(event))
    realtime.set_provider(WebSocketRealtime("/ws"))
    app = create_app(bonds)
    async with _serve(app) as port:
        uri = f"ws://127.0.0.1:{port}/ws?tenant=demo"
        async with websocket.connect(
            uri, additional_headers={"x-tenant": "demo"}
        ) as first:
            for room, reason in (("private", "denied"), ("failed", "guard error")):
                await first.send(
                    json.dumps({"event": "molecule:join", "data": {"room": room}})
                )
                assert await _receive(first) == {
                    "event": "molecule:join-denied",
                    "data": {"room": room, "reason": reason},
                }
            join = {"event": "molecule:join", "data": {"room": "room-1"}}
            await first.send(json.dumps(join))
            assert await _receive(first) == {
                "event": "molecule:joined",
                "data": {"room": "room-1"},
            }
            started = await _receive(first)
            first_id = started["data"]["presence"][0]["clientId"]
            async with websocket.connect(
                uri, additional_headers={"x-tenant": "demo"}
            ) as second:
                await second.send(json.dumps(join))
                assert (await _receive(second))["event"] == "molecule:joined"
                presence = await _receive(first)
                assert len(presence["data"]["presence"]) == 2
                assert await _receive(second) == presence
                await first.send(
                    json.dumps(
                        {
                            "event": "molecule:room-send",
                            "data": {
                                "room": "room-1",
                                "event": "ping",
                                "data": {"count": 2},
                            },
                        }
                    )
                )
                assert await asyncio.wait_for(events.get(), timeout=4) == (
                    "room-1",
                    first_id,
                    "ping",
                    {"count": 2},
                )
                await realtime.broadcast("room-1", "received", True)
                assert (
                    await _receive(first)
                    == await _receive(second)
                    == {"event": "received", "data": True}
                )
            left = await _receive(first)
            assert left["data"]["presence"] == [{"clientId": first_id}]
            assert [room for room, _ in received_guards] == [
                "private",
                "failed",
                "room-1",
                "room-1",
            ]


async def _sse_event(lines: AsyncIterator[str]) -> tuple[str, object]:
    event = ""
    async with asyncio.timeout(4):
        async for line in lines:
            if line.startswith("event: "):
                event = line[7:]
            elif line.startswith("data: "):
                return event, json.loads(line[6:])
    raise RuntimeError("SSE stream ended without an event")


async def test_live_sse_subscribe_post_and_stream_shutdown():
    bonds = _bonds()
    realtime = Realtime(bonds)
    events: asyncio.Queue = asyncio.Queue()
    realtime.on_join_request(
        lambda info: (
            info["auth"].get("seat") == "editor" and info["room"] == "workspace"
        )
    )
    realtime.on_message(lambda *event: events.put_nowait(event))
    realtime.set_provider(
        SSERealtime(
            "/events",
            keep_alive_seconds=0.05,
            cors_origin="https://console.example.test",
        )
    )
    async with _serve(create_app(bonds)) as port:
        base = f"http://127.0.0.1:{port}"
        origin = "https://console.example.test"
        headers = {"Origin": origin, "Authorization": "Bearer fixture"}
        async with httpx.AsyncClient(
            base_url=base, timeout=5, trust_env=False
        ) as client:
            preflight = await client.options("/events", headers={"Origin": origin})
            assert preflight.status_code == 204
            assert preflight.headers["access-control-allow-origin"] == origin
            async with client.stream(
                "GET", "/events?seat=editor&room=workspace&room=denied", headers=headers
            ) as response:
                assert response.status_code == 200
                lines = response.aiter_lines()
                event, hello = await _sse_event(lines)
                assert event == "connected"
                identifier = hello["clientId"]
                assert await _sse_event(lines) == (
                    "molecule:joined",
                    {"room": "workspace"},
                )
                assert (await _sse_event(lines))[0] == "molecule:presence"
                assert await _sse_event(lines) == (
                    "molecule:join-denied",
                    {"room": "denied", "reason": "denied"},
                )
                packet = {
                    "clientId": identifier,
                    "event": "molecule:room-send",
                    "data": {"room": "workspace", "event": "updated", "data": 3},
                }
                assert (await client.post("/events", json=packet)).status_code == 404
                assert (
                    await client.post("/events", json=packet, headers=headers)
                ).json() == {"ok": True}
                assert await asyncio.wait_for(events.get(), timeout=4) == (
                    "workspace",
                    identifier,
                    "updated",
                    3,
                )
                await realtime.broadcast("workspace", "reply", {"ok": True})
                assert await _sse_event(lines) == ("reply", {"ok": True})
                gone = await client.post(
                    "/events",
                    headers=headers,
                    json={
                        "clientId": identifier,
                        "event": "molecule:leave",
                        "data": {"room": "workspace"},
                    },
                )
                assert gone.status_code == 202
                assert await _sse_event(lines) == (
                    "molecule:left",
                    {"room": "workspace"},
                )
                assert not await realtime.get_rooms()
                assert (
                    await client.post("/events", json=packet, headers=headers)
                ).status_code == 403
