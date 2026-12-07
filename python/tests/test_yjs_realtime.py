import json
import os
import subprocess
from base64 import b64decode, b64encode
from pathlib import Path

import pytest

from molecule_api.bonds.yjs_realtime import (
    YJS_AWARENESS_EVENT,
    YJS_UPDATE_EVENT,
    YjsMessage,
    YjsRealtime,
    client_id_to_awareness_id,
)

pycrdt = pytest.importorskip("pycrdt")


async def test_room_lifecycle_and_caller_supplied_transport():
    delivered: list[YjsMessage] = []
    connections = []
    disconnections = []
    messages = []

    async def deliver(message: YjsMessage) -> None:
        delivered.append(message)

    provider = YjsRealtime(deliver, generate_room_id=lambda: "collaboration")
    provider.on_connection(lambda client, _: connections.append(client))
    provider.on_disconnection(
        lambda client, reason: disconnections.append((client, reason))
    )
    provider.on_message(lambda *message: messages.append(message))
    try:
        room = await provider.create_room(
            "Shared draft", {"maxClients": 1, "metadata": {"page": 5}}
        )
        assert room == {
            "id": "collaboration",
            "name": "Shared draft",
            "clients": [],
            "metadata": {"page": 5},
        }
        await provider.join_room(room["id"], "reader")
        assert (await provider.get_rooms())[0]["clients"] == ["reader"]
        assert provider.pending() == []
        assert delivered[-1]["event"] == YJS_UPDATE_EVENT
        with pytest.raises(ValueError, match="full"):
            await provider.join_room(room["id"], "writer")
        with pytest.raises(TypeError, match="binary update"):
            await provider.broadcast(room["id"], YJS_UPDATE_EVENT, {})
        await provider.apply_inbound(
            {
                "roomId": room["id"],
                "clientId": "reader",
                "event": "ping",
                "data": {"seq": 1},
            }
        )
        assert messages == [(room["id"], "reader", "ping", {"seq": 1})]
        await provider.send_to("reader", "pong", True)
        assert delivered[-1] == {
            "roomId": room["id"],
            "clientId": "reader",
            "event": "pong",
            "data": True,
        }
        await provider.leave_room(room["id"], "reader")
        assert provider.get_doc(room["id"]) is None
        assert provider.get_awareness(room["id"]) is None
        assert connections == ["reader"]
    finally:
        await provider.close()
    assert disconnections == [("reader", "close")]


def run_yjs(path: Path, source: str, data: object = None) -> str:
    return subprocess.run(
        ["node", "--input-type=module", "-e", source],
        cwd=path,
        input=json.dumps(data),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    ).stdout


async def test_original_yjs_wire_format_and_concurrent_document_convergence():
    root = os.getenv("MOLECULE_TEST_YJS_JS_DIR")
    if not root:
        pytest.skip("The JavaScript Yjs client has not been installed")
    path = Path(root)
    original = json.loads(
        run_yjs(
            path,
            """
        import * as Y from 'yjs'
        import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness'
        const doc = new Y.Doc()
        doc.clientID = 42137
        const awareness = new Awareness(doc)
        awareness.setLocalState({ name: 'Original Yjs', cursor: 3 })
        const encode = bytes => Buffer.from(bytes).toString('base64')
        const presence = encode(encodeAwarenessUpdate(awareness, [doc.clientID]))
        const draft = doc.getMap('draft')
        draft.set('first', 'original')
        const first = encode(Y.encodeStateAsUpdate(doc))
        const state = Y.encodeStateVector(doc)
        draft.set('second', 'in order')
        const second = encode(Y.encodeStateAsUpdate(doc, state))
        const legacy = 'client-😀'
        let hash = 2166136261
        for (let i = 0; i < legacy.length; ++i) hash = Math.imul(hash ^ legacy.charCodeAt(i), 16777619)
        console.log(JSON.stringify({ first, second, presence, legacyHash: hash >>> 0 }))
        awareness.destroy()
        doc.destroy()
    """,
        )
    )
    assert client_id_to_awareness_id("client-😀") == original["legacyHash"]
    provider = YjsRealtime()
    room_id = (await provider.create_room("Collaboration", {"persistent": True}))["id"]
    try:
        await provider.join_room(room_id, "javascript")
        provider.pending()
        for field in ("second", "first", "first"):
            await provider.apply_inbound(
                {
                    "roomId": room_id,
                    "clientId": "javascript",
                    "event": YJS_UPDATE_EVENT,
                    "data": b64decode(original[field]),
                }
            )
        await provider.apply_inbound(
            {
                "roomId": room_id,
                "clientId": "javascript",
                "event": YJS_AWARENESS_EVENT,
                "data": b64decode(original["presence"]),
            }
        )
        presence = await provider.get_presence(room_id)
        assert presence[0]["metadata"] == {
            "awareness": {"name": "Original Yjs", "cursor": 3}
        }
        await provider.join_room(room_id, "python")
        snapshot, awareness = provider.pending()
        assert [snapshot["event"], awareness["event"]] == [
            YJS_UPDATE_EVENT,
            YJS_AWARENESS_EVENT,
        ]
        assert snapshot["clientId"] == awareness["clientId"] == "python"
        assert isinstance(snapshot["data"], bytes)
        assert isinstance(awareness["data"], bytes)
        peer = pycrdt.Doc({"draft": pycrdt.Map()})
        peer.apply_update(snapshot["data"])
        assert peer["draft"].to_py() == {"first": "original", "second": "in order"}
        peer["draft"]["third"] = "from Python"
        await provider.apply_inbound(
            {
                "roomId": room_id,
                "clientId": "python",
                "event": YJS_UPDATE_EVENT,
                "data": peer.get_update(),
            }
        )
        [update] = provider.pending()
        assert update["clientId"] == "javascript"
        assert isinstance(update["data"], bytes)
        await provider.leave_room(room_id, "javascript")
        [removal] = provider.pending()
        assert removal["event"] == YJS_AWARENESS_EVENT
        assert removal["clientId"] == "python"
        assert isinstance(removal["data"], bytes)
        await provider.leave_room(room_id, "python")
        assert (await provider.get_rooms())[0]["clients"] == []
        decoded = json.loads(
            run_yjs(
                path,
                """
            import { readFileSync } from 'node:fs'
            import * as Y from 'yjs'
            import { Awareness, applyAwarenessUpdate } from 'y-protocols/awareness'
            const data = JSON.parse(readFileSync(0, 'utf8'))
            const doc = new Y.Doc()
            doc.clientID = 99713
            const binary = field => Buffer.from(data[field], 'base64')
            Y.applyUpdate(doc, binary('pythonUpdate'))
            Y.applyUpdate(doc, binary('first'))
            Y.applyUpdate(doc, binary('second'))
            const awareness = new Awareness(doc)
            applyAwarenessUpdate(awareness, binary('snapshot'), 'python')
            const before = awareness.getStates().get(42137)
            applyAwarenessUpdate(awareness, binary('removal'), 'python')
            console.log(JSON.stringify({
                draft: doc.getMap('draft').toJSON(), before, removed: !awareness.getStates().has(42137)
            }))
            awareness.destroy()
            doc.destroy()
        """,
                {
                    "pythonUpdate": b64encode(update["data"]).decode(),
                    "snapshot": b64encode(awareness["data"]).decode(),
                    "removal": b64encode(removal["data"]).decode(),
                    "first": original["first"],
                    "second": original["second"],
                },
            )
        )
        assert decoded == {
            "draft": {
                "first": "original",
                "second": "in order",
                "third": "from Python",
            },
            "before": {"name": "Original Yjs", "cursor": 3},
            "removed": True,
        }
    finally:
        await provider.close()
