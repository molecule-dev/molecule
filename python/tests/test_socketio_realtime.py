"""Exercise Socket.IO with its Engine.IO wire protocol and a published JS client."""

import asyncio
import json
import os
import shutil
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from molecule_api.bonds.socketio_realtime import SocketIORealtime
from molecule_api.realtime import Realtime
from molecule_api.server import create_app
from test_realtime import _bonds, _serve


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


_SOCKETIO_JOURNEY = """
async function exercise(io, origin, transport) {
  const socket = io(origin + '/room-api', {
    path: '/events', transports: [transport], auth: {team:'qa'},
    extraHeaders:{'x-fixture-join':'allowed'}, reconnection:false, forceNew:true,
    autoConnect:false, autoUnref:true,
  });
  function next(event) {
    return new Promise((resolve,reject) => {
      const timeout = setTimeout(() => reject(new Error(event + ' timed out')), 3000);
      socket.once(event, value => { clearTimeout(timeout); resolve(value); });
    });
  }
  async function emit(event, payload, response) {
    const result = next(response);
    socket.emit(event,payload);
    return result;
  }
  try {
    const ready = next('connect');
    socket.connect();
    await ready;
    const invalid = await emit('molecule:join',{room:''},'molecule:join-denied');
    const denied = await emit('molecule:join',{room:'archived'},'molecule:join-denied');
    const membership = next('molecule:presence');
    const joined = await emit('molecule:join',{room:'shared'},'molecule:joined');
    const members = await membership;
    const messages = [];
    const copies = new Promise((resolve,reject) => {
      const timeout = setTimeout(() => reject(new Error('room copies timed out')),3000);
      socket.on('copy', value => {
        messages.push(value);
        if (messages.length === 2) { clearTimeout(timeout); resolve(messages); }
      });
    });
    socket.emit('plain',{first:1},{second:2});
    const plain = await copies;
    const direct = await emit('molecule:room-send',
      {room:'shared',event:'edit',data:{revision:5}},'changed');
    const left = await emit('molecule:leave',{room:'shared'},'molecule:left');
    return {invalid,denied,joined,member:members.presence[0].clientId === socket.id,
            plain,direct,left,transport:socket.io.engine.transport.name};
  } finally {
    socket.disconnect();
  }
}
"""


@pytest.mark.parametrize("transport", ["polling", "websocket"])
async def test_socketio_matches_original_live_room_lifecycle(
    transport,
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_SOCKETIO_SERVER_JS_DIR")
    client_path = os.getenv("MOLECULE_TEST_SOCKETIO_JS_PATH")
    node = shutil.which("node")
    if not node or not fixture or not client_path:
        pytest.skip("The pinned original Socket.IO server and client are required")
    pytest.importorskip("socketio")

    original = await run_original_provider(
        "bonds/realtime/socketio",
        _SOCKETIO_JOURNEY
        + """
        const {createServer} = await import('node:http');
        const {io} = await import('socket.io-client');
        const server = createServer((_request,response) => response.end('OK'));
        const adapter = provider.createProvider({
          deferAttach:true,namespace:'/room-api',
          serverOptions:{path:'/events',allowUpgrades:false,pingInterval:4000,
                         pingTimeout:3000,maxHttpBufferSize:65536},
        });
        adapter.attachHttpServer(server);
        await adapter.broadcast('unused','ignored',null);
        const room = await adapter.createRoom('managed',{maxClients:1});
        adapter.onConnection(async id => {
          await adapter.joinRoom(room.id,id);
          await adapter.joinRoom(room.id,id);
        });
        adapter.onJoinRequest(request => request.auth.team === 'qa');
        adapter.onJoinRequest(request => request.room === 'shared' &&
                                      request.headers['x-fixture-join'] === 'allowed');
        adapter.onMessage(async (roomId,id,event,payload) => {
          if(event === 'plain') await adapter.sendTo(id,'copy',{roomId,payload});
          if(event === 'edit') await adapter.broadcast(roomId,'changed',payload);
        });
        let disconnected;
        const finished = new Promise(resolve => {disconnected = resolve});
        adapter.onDisconnection(disconnected);
        server.listen(0,'127.0.0.1');
        await new Promise(resolve => server.once('listening',resolve));
        try {
          const journey = await exercise(io,'http://127.0.0.1:'+server.address().port,data.transport);
          await finished;
          const rooms = await adapter.getRooms();
          const presence = await adapter.getPresence(room.id);
          process.stdout.write(JSON.stringify({journey,rooms,presence}));
        } finally {
          await adapter.close();
        }
        """,
        {"transport": transport},
        fixtures=(fixture,),
    )

    adapter = SocketIORealtime(
        "/events",
        namespace="/room-api",
        ping_interval=4,
        ping_timeout=3,
        max_http_buffer_size=65536,
        allow_upgrades=False,
    )
    app = FastAPI()
    adapter.mount(app)
    adapter.mount(app)
    assert sum(getattr(route, "path", None) == "/events" for route in app.routes) == 1
    await adapter.broadcast("unused", "ignored", None)
    room = await adapter.create_room("managed", {"maxClients": 1})
    disconnected = asyncio.Event()

    async def joined(client_id, _info):
        await adapter.join_room(room["id"], client_id)
        await adapter.join_room(room["id"], client_id)

    async def receive(room_id, client_id, event, payload):
        if event == "plain":
            await adapter.send_to(
                client_id, "copy", {"roomId": room_id, "payload": payload}
            )
        if event == "edit":
            await adapter.broadcast(room_id, "changed", payload)

    adapter.on_connection(joined)
    adapter.on_disconnection(lambda *_: disconnected.set())
    adapter.on_join_request(lambda request: request["auth"].get("team") == "qa")
    adapter.on_join_request(
        lambda request: (
            request["room"] == "shared"
            and request.get("headers", {}).get("x-fixture-join") == "allowed"
        )
    )
    adapter.on_message(receive)
    try:
        async with _serve(app) as port:
            process = await asyncio.create_subprocess_exec(
                node,
                "--input-type=module",
                "--eval",
                _SOCKETIO_JOURNEY
                + """
                const {io} = await import(process.argv[1]);
                process.stdout.write(JSON.stringify(await exercise(io,process.argv[2],process.argv[3])));
                """,
                Path(client_path).resolve().as_uri(),
                f"http://127.0.0.1:{port}",
                transport,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env={"PATH": os.environ.get("PATH", os.defpath)},
            )
            try:
                output, _ = await asyncio.wait_for(process.communicate(), timeout=20)
            except TimeoutError:
                if process.returncode is None:
                    process.kill()
                    await process.wait()
                pytest.fail("The Python Socket.IO journey timed out", pytrace=False)
            assert process.returncode == 0 and output
            await asyncio.wait_for(disconnected.wait(), timeout=4)
            assert {
                "journey": json.loads(output),
                "rooms": await adapter.get_rooms(),
                "presence": await adapter.get_presence(room["id"]),
            } == original
    finally:
        await adapter.close()
