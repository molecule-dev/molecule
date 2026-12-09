"""Cross-database tests for canonical direct messages and authorized events."""

import asyncio
import os
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.websocket_realtime import WebSocketRealtime
from molecule_api.resources.messages import DirectMessages, MessageInput
from molecule_api.server import MESSAGE, USER, create_app


def _registry(database):
    bonds = BondRegistry()
    key = secrets.token_hex(32)
    bonds.bond("database", database)
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    return bonds


async def test_concurrent_messages_preserve_pair_identity_and_unread_totals(
    resource_database,
    run_original_resource_database,
):
    bonds = _registry(resource_database)
    app = create_app(bonds, [MESSAGE])
    messages = bonds.require("message", as_type=DirectMessages)
    first, second = str(uuid4()), str(uuid4())
    async with app.router.lifespan_context(app):
        threads = await asyncio.gather(
            *(
                messages.create(first, second)
                if index % 2
                else messages.create(second, first)
                for index in range(12)
            )
        )
        assert len({thread["id"] for thread in threads}) == 1
        thread = threads[0]
        assert [thread["participantAId"], thread["participantBId"]] == sorted(
            (first, second)
        )
        await asyncio.gather(
            *(
                messages.send(
                    thread["id"], first, MessageInput(body=f"Message {index}")
                )
                for index in range(20)
            )
        )
        assert await messages.unread(first) == 0
        assert await messages.unread(second) == 20
        assert await messages.count_messages(thread["id"]) == 20
        await messages.mark_read(thread["id"], second)
        await messages.send(thread["id"], first, MessageInput(body="After the read"))
        assert await messages.unread(second) == 1

    if os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR"):
        reference = await run_original_resource_database(
            "message",
            """
            const {bond}=await import('@molecule/api-bond');
            const broadcasts=[];
            bond('realtime',{broadcast:async(room,event,payload)=>broadcasts.push([room,event,payload])});
            try {
              const threads = await Promise.all(Array.from({length:12},(_,index)=>
                index%2 ? provider.getOrCreateThread(data.first,data.second) :
                  provider.getOrCreateThread(data.second,data.first)));
              const thread=threads[0];
              await Promise.all(Array.from({length:20},(_,index)=>
                provider.sendMessage(thread.id,data.first,'Message '+index)));
              const unread=await provider.getTotalUnreadCount(data.second);
              const count=await provider.countMessages(thread.id);
              await provider.markRead(thread.id,data.second);
              await provider.sendMessage(thread.id,data.first,'After the read');
              process.stdout.write(JSON.stringify({
                samePair:threads.every(row=>row.id===thread.id),
                participants:[thread.participantAId,thread.participantBId],
                writerUnread:await provider.getTotalUnreadCount(data.first),
                unread,count,afterRead:await provider.getTotalUnreadCount(data.second),
                sentEvents:broadcasts.filter(([room,event,payload])=>room==='thread:'+thread.id&&
                  event==='message:sent'&&Array.isArray(payload.attachments)).length,
                readEvents:broadcasts.filter(([room,event,payload])=>room==='thread:'+thread.id&&
                  event==='message:read'&&payload.readerId===data.second).length,
              }));
            } finally { await pool.end(); }
            """,
            "messages.sql",
            {"first": first, "second": second},
        )
        assert reference == {
            "samePair": True,
            "participants": sorted((first, second)),
            "writerUnread": 0,
            "unread": 20,
            "count": 20,
            "afterRead": 1,
            "sentEvents": 21,
            "readEvents": 1,
        }


def test_message_routes_require_participants_and_authorize_private_realtime(
    resource_database,
):
    bonds = _registry(resource_database)
    bonds.bond("realtime", WebSocketRealtime("/message-events"))
    app = create_app(bonds, [MESSAGE, USER])
    with TestClient(app) as client:

        def account(name):
            created = client.post(
                "/api/users",
                json={"username": name, "password": "valid-password"},
            )
            assert created.status_code == 201
            return (
                created.json()["props"]["id"],
                {"Authorization": created.headers["authorization"]},
            )

        owner, owner_headers = account("message-owner")
        reader, reader_headers = account("message-recipient")
        _, outsider_headers = account("message-outsider")
        client.cookies.clear()
        root = "/api/message-threads"
        assert client.get(root).status_code == 401
        below = client.post(root, headers=owner_headers, json={"participantId": owner})
        assert (
            below.status_code == 400
            and below.json()["errorKey"] == "message.error.selfThread"
        )
        created = client.post(
            root, headers=owner_headers, json={"participantId": reader}
        )
        assert created.status_code == 201
        thread_id = created.json()["id"]
        inverse = client.post(
            root, headers=reader_headers, json={"participantId": owner}
        )
        assert inverse.status_code == 201 and inverse.json()["id"] == thread_id
        thread = f"{root}/{thread_id}"
        assert client.get(root, headers=outsider_headers).json()["data"] == []
        forbidden = client.get(thread, headers=outsider_headers)
        assert forbidden.status_code == 403
        assert forbidden.json()["errorKey"] == "message.error.notParticipant"
        assert (
            client.get(thread + "/messages", headers=outsider_headers).status_code
            == 403
        )
        assert (
            client.post(thread + "/read", headers=outsider_headers).status_code == 403
        )
        room = f"thread:{thread_id}"
        request = {"event": "molecule:join", "data": {"room": room}}
        with client.websocket_connect(
            f"/message-events?userId={reader}",
            headers=outsider_headers,
        ) as denied:
            denied.send_json(request)
            assert denied.receive_json()["event"] == "molecule:join-denied"
        with client.websocket_connect(
            "/message-events", headers=reader_headers
        ) as allowed:
            allowed.send_json(request)
            assert allowed.receive_json() == {
                "event": "molecule:joined",
                "data": {"room": room},
            }
            assert allowed.receive_json()["event"] == "molecule:presence"
            attachment = {"url": "https://example.com/preview.png", "mime": "image/png"}
            response = client.post(
                thread + "/messages",
                headers=owner_headers,
                json={"body": "New attachment", "attachments": [attachment]},
            )
            assert response.status_code == 201
            message = response.json()
            event = allowed.receive_json()
            assert (
                event["event"] == "message:sent"
                and event["data"]["id"] == message["id"]
            )
            assert (
                event["data"]["attachments"] == message["attachments"] == [attachment]
            )
            assert client.get(
                root + "/unread-count", headers=reader_headers
            ).json() == {"unreadCount": 1}
            assert (
                client.post(thread + "/read", headers=reader_headers).status_code == 204
            )
            event = allowed.receive_json()
            assert (
                event["event"] == "message:read" and event["data"]["readerId"] == reader
            )
        assert client.get(root + "/unread-count", headers=reader_headers).json() == {
            "unreadCount": 0
        }
        msg_path = f"{root}/messages/{message['id']}"
        assert (
            client.patch(
                msg_path, headers=reader_headers, json={"body": "Rejected"}
            ).status_code
            == 404
        )
        assert client.delete(msg_path, headers=reader_headers).status_code == 404
        edited = client.patch(
            msg_path, headers=owner_headers, json={"body": "Corrected"}
        )
        assert edited.status_code == 200 and edited.json()["editedAt"]
        assert client.delete(msg_path, headers=owner_headers).status_code == 204
        assert client.delete(msg_path, headers=owner_headers).status_code == 404
        page = client.get(thread + "/messages", headers=reader_headers)
        [deleted] = page.json()["data"]
        assert (
            deleted["body"] == ""
            and deleted["attachments"] == []
            and deleted["deletedAt"]
        )
        page = client.get(
            thread + "/messages",
            headers=reader_headers,
            params={"before": message["createdAt"]},
        )
        assert page.json()["data"] == []


async def test_direct_message_routes_match_original_express(compare_mounted_resource):
    cases = [
        ("GET", "", "none", None, None),
        ("POST", "", "owner", {"participantId": ":owner"}, None),
        ("POST", "", "owner", {"participantId": "missing-id"}, None),
        ("POST", "", "owner", {"participantId": ":observer"}, "thread"),
        ("POST", "", "observer", {"participantId": ":owner"}, None),
        ("GET", "", "outsider", None, None),
        ("GET", "/:thread", "outsider", None, None),
        ("GET", "/:thread/messages", "outsider", None, None),
        ("GET", "/:thread/messages?before=invalid", "outsider", None, None),
        ("POST", "/:thread/read", "outsider", None, None),
        ("GET", "/:thread", "owner", None, None),
        ("POST", "/:thread/messages", "owner", {"body": ""}, None),
        ("POST", "/:thread/messages", "owner", {"body": "   "}, None),
        (
            "POST",
            "/:thread/messages",
            "owner",
            {
                "body": "bad link",
                "attachments": [
                    {"url": "relative", "mime": "image/png"},
                ],
            },
            None,
        ),
        (
            "POST",
            "/:thread/messages",
            "owner",
            {
                "body": "Fixture",
                "attachments": [
                    {
                        "url": "https://fixture.example.test/photo.png",
                        "mime": "image/png",
                    }
                ],
            },
            "message",
        ),
        ("GET", "/unread-count", "observer", None, None),
        ("GET", "/:thread/messages?limit=1", "observer", None, None),
        ("POST", "/:thread/read", "observer", None, None),
        ("GET", "/unread-count", "observer", None, None),
        ("PATCH", "/messages/:message", "observer", {"body": "Denied"}, None),
        ("PATCH", "/messages/:message", "owner", {"body": "Edited"}, None),
        ("DELETE", "/messages/:message", "observer", None, None),
        ("DELETE", "/messages/:message", "owner", None, None),
        ("DELETE", "/messages/:message", "owner", None, None),
        ("GET", "/:thread/messages", "observer", None, None),
        ("GET", "/:thread/messages?before=invalid", "observer", None, None),
        (
            "GET",
            "/:thread/messages?before=2000-01-01T00%3A00%3A00.000Z",
            "observer",
            None,
            None,
        ),
        ("GET", "?limit=2&offset=0", "observer", None, None),
        ("GET", "?limit=2&offset=-1", "observer", None, None),
    ]
    await compare_mounted_resource(
        "message",
        None,
        "messages.sql",
        MESSAGE,
        cases,
        same_database_engine=True,
        path_prefix="/message-threads",
        canonical_participants=True,
        generated_timestamps=("editedAt", "deletedAt", "lastMessageAt"),
    )
