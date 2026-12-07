"""Cross-database tests for canonical direct messages and authorized events."""

import asyncio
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
