"""Verify private thread messages and read-position consistency."""

import asyncio
import os
import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.threads import ThreadInput, Threads
from molecule_api.server import THREAD, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_concurrent_read_markers_reference_messages_in_the_same_thread(
    resource_database,
    run_original_resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [THREAD])
    threads = bonds.require("thread", as_type=Threads)
    owner, foreign = str(uuid4()), str(uuid4())
    async with app.router.lifespan_context(app):
        first, second = await asyncio.gather(
            threads.create(owner, ThreadInput(title="One")),
            threads.create(owner, ThreadInput(title="Two")),
        )
        message = await threads.add_message(first["id"], owner, "First note")
        other = await threads.add_message(second["id"], owner, "Other note")
        assert await threads.unread(owner) == 2
        assert not await threads.mark_read(first["id"], foreign, message["id"])
        assert not await threads.mark_read(first["id"], owner, other["id"])
        assert all(
            await asyncio.gather(
                *(
                    threads.mark_read(first["id"], owner, message["id"])
                    for _ in range(8)
                )
            )
        )
        assert (
            await threads.store.count(
                "thread_read_status", threadId=first["id"], userId=owner
            )
            == 1
        )
        assert await threads.unread(owner) == 1
        assert await threads.delete_message(message["id"], owner)
        assert (
            await threads.store.count(
                "thread_read_status", threadId=first["id"], userId=owner
            )
            == 0
        )
        assert await threads.delete(second["id"], owner)
        assert await threads.unread(owner) == 0

    if os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR"):
        original = await run_original_resource_database(
            "thread",
            """
            try {
              const [first,second] = await Promise.all([
                provider.createThread(data.owner,{title:'First'}),
                provider.createThread(data.owner,{title:'Second'}),
              ]);
              const [one,two] = await Promise.all([
                provider.addMessage(first.id,data.owner,{body:'One'}),
                provider.addMessage(second.id,data.owner,{body:'Two'}),
              ]);
              const unread = await provider.getUnreadCount(data.owner);
              const wrongOwner = await provider.markRead(first.id,data.foreign,one.id);
              const wrongThread = await provider.markRead(first.id,data.owner,two.id);
              const markers = await Promise.all(Array.from({length:8},
                () => provider.markRead(first.id,data.owner,one.id)));
              const read = await provider.getUnreadCount(data.owner);
              const records = (await pool.query('SELECT * FROM "thread_read_status"')).rows.length;
              await provider.deleteMessage(one.id,data.owner);
              const afterDeletion = (await pool.query('SELECT * FROM "thread_read_status"')).rows.length;
              process.stdout.write(JSON.stringify({unread,wrongOwner,wrongThread,markers,read,records,afterDeletion}));
            } finally { await pool.end(); }
            """,
            "threads.sql",
            {"owner": owner, "foreign": foreign},
        )
        assert original == {
            "unread": 2,
            "wrongOwner": False,
            "wrongThread": False,
            "markers": [True] * 8,
            "read": 1,
            "records": 1,
            "afterDeletion": 0,
        }


def test_thread_http_does_not_expose_or_change_another_users_threads(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [THREAD, USER])
    threads = bonds.require("thread", as_type=Threads)
    with TestClient(app) as client:
        users = []
        for name in ("thread-owner", "thread-viewer"):
            signup = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert signup.status_code == 201
            users.append({"Authorization": signup.headers["authorization"]})
        owner, viewer = users
        client.cookies.clear()
        url = "/api/threads"
        assert client.get(url + "/unread").status_code == 401
        invalid = client.post(
            url, headers=owner, json={"title": "😀" * 500, "resourceType": None}
        )
        assert invalid.status_code == 400
        assert invalid.json() == {
            "error": "resourceType: Invalid input: expected string, received null",
            "errorKey": "thread.error.validationFailed",
        }
        row = client.post(
            url,
            headers=owner,
            json={"title": "Notes", "resourceType": "project", "resourceId": "roadmap"},
        ).json()
        thread_id = row["id"]
        detail = f"{url}/{thread_id}"
        denied = client.get(detail, headers=viewer)
        assert denied.status_code == 404 and denied.json() == {
            "error": "Not found.",
            "errorKey": "resource.error.notFound",
        }
        assert (
            client.patch(detail, headers=viewer, json={"closed": True}).status_code
            == 404
        )
        assert client.delete(detail, headers=viewer).status_code == 404
        assert client.get(detail + "/messages", headers=viewer).status_code == 404
        message_error = client.post(
            detail + "/messages", headers=owner, json={"body": ""}
        )
        assert message_error.status_code == 400 and message_error.json() == {
            "error": "body: Too small: expected string to have >=1 characters",
            "errorKey": "thread.error.validationFailed",
        }
        assert (
            client.post(
                detail + "/messages", headers=viewer, json={"body": "Other"}
            ).status_code
            == 404
        )

        first = client.post(
            detail + "/messages", headers=owner, json={"body": "First"}
        ).json()
        second = client.post(
            detail + "/messages", headers=owner, json={"body": "Second"}
        ).json()
        stamp = datetime(2026, 12, 1, tzinfo=UTC)
        for i, message in enumerate((first, second)):
            update = {"createdAt": stamp + timedelta(seconds=i)}
            message_id = message["id"]
            client.portal.call(
                lambda update=update, message_id=message_id: threads.store.update(
                    "thread_messages", update, id=message_id
                )
            )
        page = client.get(
            detail + "/messages", headers=owner, params={"limit": 1, "offset": 1}
        ).json()
        assert [message["id"] for message in page["data"]] == [second["id"]]
        assert page["total"] == 2
        assert client.get(url + "/unread", headers=owner).json() == {"count": 1}
        assert client.post(detail + "/read", headers=owner, json={}).status_code == 400
        assert (
            client.post(
                detail + "/read",
                headers=viewer,
                json={"lastReadMessageId": second["id"]},
            ).status_code
            == 404
        )
        assert (
            client.post(
                detail + "/read", headers=owner, json={"lastReadMessageId": first["id"]}
            ).status_code
            == 204
        )
        assert client.get(url + "/unread", headers=owner).json() == {"count": 1}
        assert (
            client.post(
                detail + "/read",
                headers=owner,
                json={"lastReadMessageId": second["id"]},
            ).status_code
            == 204
        )
        assert client.get(url + "/unread", headers=owner).json() == {"count": 0}

        message_url = f"{url}/messages/{second['id']}"
        assert (
            client.put(message_url, headers=viewer, json={"body": "Other"}).status_code
            == 404
        )
        edited = client.put(message_url, headers=owner, json={"body": "Edited"}).json()
        assert edited["body"] == "Edited" and edited["editedAt"] is not None
        assert (
            client.patch(detail, headers=owner, json={"closed": True}).json()["closed"]
            is True
        )
        assert (
            client.get(
                url, headers=owner, params={"closed": "true", "resourceId": "roadmap"}
            ).json()["total"]
            == 1
        )
        closed_write = client.post(
            detail + "/messages", headers=owner, json={"body": "Closed"}
        )
        assert closed_write.status_code == 404 and closed_write.json() == {
            "error": "Thread is closed or not found",
            "errorKey": "thread.error.closedOrNotFound",
        }
        assert client.delete(message_url, headers=viewer).status_code == 404
        assert client.delete(message_url, headers=owner).status_code == 204
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(url, headers=owner).json()["data"] == []


async def test_thread_routes_match_original_express(compare_mounted_resource):
    cases = [
        ("GET", "/unread", "none", None, None),
        ("POST", "", "owner", {"title": "😀" * 500, "resourceType": None}, None),
        (
            "POST",
            "",
            "owner",
            {"title": "Notes", "resourceType": "project", "resourceId": "roadmap"},
            "thread",
        ),
        ("GET", "/:thread", "owner", None, None),
        ("GET", "/:thread", "observer", None, None),
        ("PATCH", "/:thread", "observer", {"closed": True}, None),
        ("DELETE", "/:thread", "observer", None, None),
        ("GET", "/:thread/messages", "observer", None, None),
        ("POST", "/:thread/messages", "owner", {"body": ""}, None),
        ("POST", "/:thread/messages", "observer", {"body": "Denied"}, None),
        ("POST", "/:thread/messages", "owner", {"body": "First note"}, "note"),
        ("GET", "/:thread/messages?limit=1&offset=0", "owner", None, None),
        ("GET", "/unread", "owner", None, None),
        ("POST", "/:thread/read", "owner", {}, None),
        ("POST", "/:thread/read", "observer", {"lastReadMessageId": ":note"}, None),
        ("POST", "/:thread/read", "owner", {"lastReadMessageId": ":note"}, None),
        ("GET", "/unread", "owner", None, None),
        ("PUT", "/messages/:note", "observer", {"body": "Denied"}, None),
        ("PUT", "/messages/:note", "owner", {"body": "Edited"}, None),
        ("PATCH", "/:thread", "owner", {"closed": True}, None),
        ("GET", "?closed=true&resourceId=roadmap", "owner", None, None),
        ("POST", "/:thread/messages", "owner", {"body": "Closed"}, None),
        ("DELETE", "/messages/:note", "observer", None, None),
        ("DELETE", "/messages/:note", "owner", None, None),
        ("DELETE", "/:thread", "owner", None, None),
        ("GET", "", "owner", None, None),
    ]
    await compare_mounted_resource(
        "thread",
        None,
        "threads.sql",
        THREAD,
        cases,
        same_database_engine=True,
        generated_timestamps=("editedAt",),
    )
