"""Exercise Socket.IO with its Engine.IO wire protocol and a published JS client."""

import asyncio
import json
import os
import shutil
from pathlib import Path

import httpx
import pytest
from test_realtime import _bonds, _serve

from molecule_api.bonds.socketio_realtime import SocketIORealtime
from molecule_api.realtime import Realtime
from molecule_api.server import create_app


async def test_socketio_polling_join_dispatch_and_teardown():
    pytest.importorskip("socketio")
    bonds = _bonds()
    realtime = Realtime(bonds)
    seen: asyncio.Queue = asyncio.Queue()
    realtime.on_join_request(
        lambda request: (
            request["auth"].get("tenant") == "qa" and request["room"] == "docs"
        )
    )
    realtime.on_message(lambda *event: seen.put_nowait(event))
    realtime.set_provider(SocketIORealtime())
    async with (
        _serve(create_app(bonds)) as port,
        httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{port}", timeout=5, trust_env=False
        ) as client,
    ):
        connect = {"EIO": "4", "transport": "polling"}
        opened = await client.get("/socket.io/", params=connect)
        assert opened.status_code == 200 and opened.text.startswith("0")
        connect["sid"] = json.loads(opened.text[1:])["sid"]

        async def send(packet: str) -> None:
            response = await client.post("/socket.io/", params=connect, content=packet)
            assert response.status_code == 200

        async def poll() -> list[str]:
            response = await client.get("/socket.io/", params=connect)
            assert response.status_code == 200
            return response.text.split("\x1e")

        await send('40{"tenant":"qa"}')
        ready = (await poll())[0]
        assert ready.startswith("40")
        local = json.loads(ready[2:])["sid"]
        await send('42["molecule:join",{"room":"docs"}]')
        packets = await poll()
        while len(packets) < 2:
            packets.extend(await poll())
        assert [json.loads(packet[2:])[0] for packet in packets] == [
            "molecule:joined",
            "molecule:presence",
        ]
        assert (await realtime.get_rooms())[0]["clients"] == [local]
        await send(
            '42["molecule:room-send",{"room":"docs","event":"edit","data":{"version":2}}]'
        )
        assert await asyncio.wait_for(seen.get(), timeout=4) == (
            "docs",
            local,
            "edit",
            {"version": 2},
        )
        await realtime.broadcast("docs", "updated", {"version": 3})
        assert json.loads((await poll())[0][2:]) == ["updated", {"version": 3}]
        await send("41")
        async with asyncio.timeout(4):
            while await realtime.get_rooms():
                await asyncio.sleep(0.01)


async def test_socketio_original_javascript_client_can_join_and_exchange_events():
    pytest.importorskip("socketio")
    node = shutil.which("node")
    client_path = os.getenv("MOLECULE_TEST_SOCKETIO_JS_PATH")
    if not node or not client_path:
        pytest.skip("Node and the published Socket.IO client package are required")
    bonds = _bonds()
    realtime = Realtime(bonds)
    realtime.on_join_request(
        lambda request: (
            request["auth"].get("team") == "qa" and request["room"] == "shared"
        )
    )

    async def reply(room, _client, event, data):
        if event == "edit":
            await realtime.broadcast(room, "changed", data)

    realtime.on_message(reply)
    realtime.set_provider(SocketIORealtime(namespace="/api"))
    source = """
      import assert from 'node:assert/strict';
      const { io } = await import(process.argv[1]);
      const base = process.argv[2];
      for (const transport of ['polling', 'websocket']) {
        const socket = io(base + '/api', {
          path: '/socket.io', transports: [transport], auth: { team: 'qa' },
          reconnection: false, forceNew: true, autoUnref: true,
        });
        const once = (event) => new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error(event + ' timed out')), 3000);
          socket.once(event, (value) => { clearTimeout(timeout); resolve(value); });
        });
        try {
          await once('connect');
          const ready = once('molecule:joined');
          const members = once('molecule:presence');
          socket.emit('molecule:join', { room: 'shared' });
          assert.deepEqual(await ready, { room: 'shared' });
          const presence = await members;
          assert.ok(presence.presence.some((entry) => entry.clientId === socket.id));
          const reply = once('changed');
          socket.emit('molecule:room-send', { room: 'shared', event: 'edit', data: { revision: 5 } });
          assert.deepEqual(await reply, { revision: 5 });
          console.log(transport);
        } finally {
          socket.disconnect();
        }
      }
    """
    async with _serve(create_app(bonds)) as port:
        process = await asyncio.create_subprocess_exec(
            node,
            "--input-type=module",
            "-e",
            source,
            Path(client_path).resolve().as_uri(),
            f"http://127.0.0.1:{port}",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, error = await asyncio.wait_for(process.communicate(), timeout=12)
        assert process.returncode == 0, error.decode()
        assert output.decode().splitlines() == ["polling", "websocket"]
