"""Forum state changes and public routes on both supported databases."""

import asyncio
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.forum_threads import ForumThreads, ReplyCreate, ThreadCreate
from molecule_api.server import FORUM_THREAD, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def test_public_forum_with_author_and_moderator_gates(resource_database):
    bonds = _bonds(resource_database)
    moderators = set()
    bonds.bond("forum-moderation", moderators.__contains__)
    app = create_app(bonds, [USER, FORUM_THREAD])
    with TestClient(app) as client:

        def signup(name):
            result = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert result.status_code == 201
            return result.json()["props"]["id"], {
                "Authorization": result.headers["authorization"]
            }

        _, author = signup("forum-author")
        _, participant = signup("forum-participant")
        mod_id, mod = signup("forum-moderator")
        moderators.add(mod_id)
        client.cookies.clear()
        base = "/api/forum-threads"
        assert client.get(base).json() == {"data": [], "total": 0}
        assert client.get(base, params={"limit": 101}).status_code == 400
        assert (
            client.post(
                base, json={"title": "Need a session", "body": "Draft"}
            ).status_code
            == 401
        )
        category = str(uuid4())
        first = client.post(
            base,
            headers=author,
            json={"title": "Québec reads", "body": "Start", "category_id": category},
        ).json()
        second = client.post(
            base, headers=author, json={"title": "Other thread", "body": "Second"}
        ).json()
        assert first["slug"] == "quebec-reads"
        one, two = base + "/" + first["id"], base + "/" + second["id"]
        assert client.get(one).json()["view_count"] == 0
        assert client.get(one).json()["view_count"] == 1
        assert (
            client.put(one, headers=participant, json={"title": "Denied"}).status_code
            == 404
        )
        assert (
            client.put(one, headers=author, json={"is_pinned": True}).status_code == 404
        )
        assert (
            client.put(one, headers=author, json={"title": "Updated"}).json()["title"]
            == "Updated"
        )
        pinned = client.put(
            one, headers=mod, json={"is_pinned": True, "status": "closed"}
        )
        assert pinned.json()["is_pinned"] is True
        assert (
            client.get(base, params={"sort": "pinned", "limit": 1}).json()["data"][0][
                "id"
            ]
            == first["id"]
        )
        assert client.get(base, params={"category_id": category}).json()["total"] == 1
        assert client.get(base, params={"status": "closed"}).json()["total"] == 1
        reply = client.post(
            one + "/replies",
            headers=participant,
            json={"body": "Closed can receive replies"},
        )
        assert reply.status_code == 201
        reply_id = reply.json()["id"]
        nested = {"body": "Child", "parent_reply_id": reply_id}
        assert (
            client.post(two + "/replies", headers=participant, json=nested).status_code
            == 400
        )
        assert (
            client.post(one + "/replies", headers=participant, json=nested).status_code
            == 201
        )
        assert client.post(
            one + "/vote", headers=participant, json={"value": 1}
        ).json() == {"score": 1}
        assert client.post(
            one + "/vote", headers=participant, json={"value": 1}
        ).json() == {"score": 1}
        assert client.post(
            one + "/vote", headers=participant, json={"value": -1}
        ).json() == {"score": -1}
        reply_path = f"{base}/replies/{reply_id}"
        assert client.post(
            reply_path + "/vote", headers=author, json={"value": 1}
        ).json() == {"score": 1}
        assert client.delete(reply_path, headers=author).status_code == 404
        assert client.delete(reply_path, headers=mod).status_code == 204
        [parent, child] = client.get(one + "/replies").json()
        assert parent["body"] == "[deleted]" and parent["is_deleted"] is True
        assert child["parent_reply_id"] == parent["id"]
        assert (
            client.put(one, headers=mod, json={"status": "locked"}).status_code == 200
        )
        assert (
            client.post(
                one + "/replies", headers=participant, json={"body": "Late"}
            ).status_code
            == 400
        )
        assert client.delete(one, headers=participant).status_code == 404
        assert client.delete(one, headers=mod).status_code == 204
        assert client.get(one).status_code == 404


async def test_concurrent_forum_votes_views_and_replies_do_not_lose_updates(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [FORUM_THREAD])
    forum = bonds.require("forum-thread", as_type=ForumThreads)
    author, voters = str(uuid4()), [str(uuid4()) for _ in range(12)]
    async with app.router.lifespan_context(app):
        thread = await forum.create(
            author, ThreadCreate(title="Concurrent", body="Topic")
        )
        identifier = thread["id"]
        await asyncio.gather(
            *(
                operation
                for index, voter in enumerate(voters)
                for operation in (
                    forum.vote(voter, "thread", identifier, 1),
                    forum.reply(
                        identifier, voter, ReplyCreate(body=f"Comment {index}")
                    ),
                    forum.view(identifier),
                )
            )
        )
        await asyncio.gather(
            *(forum.vote(voters[0], "thread", identifier, -1) for _ in range(4))
        )
        current = await forum.get(identifier)
        assert current["vote_score"] == 10
        assert current["reply_count"] == current["view_count"] == 12
        assert len(await forum.replies(identifier)) == 12


async def test_forum_threads_match_original_express_routes(compare_mounted_resource):
    thread = {"title": "Québec reads", "body": "First message"}
    cases = [
        ["GET", "", "none", None],
        ["GET", "?limit=101", "none", None],
        ["GET", "?page=1e0&limit=0x19", "none", None],
        ["GET", "?category_id=invalid-uuid", "none", None],
        ["POST", "", "none", thread],
        ["POST", "", "owner", {**thread, "title": "🙂" * 256}],
        ["POST", "", "owner", thread, "id"],
        ["POST", "", "owner", {"title": "Other", "body": "Second thread"}, "second"],
        ["GET", "/:id", "none", None],
        ["GET", "/:id", "none", None],
        ["PUT", "/:id", "observer", {"title": "Denied"}],
        ["PUT", "/:id", "owner", {"is_pinned": True}],
        ["PUT", "/:id", "owner", {"title": "Updated"}],
        ["PUT", "/:id", "moderator", {"is_pinned": True, "status": "closed"}],
        ["GET", "?sort=pinned&limit=1", "none", None],
        ["GET", "?status=closed", "none", None],
        ["POST", "/:id/replies", "observer", {"body": "Parent"}, "reply"],
        [
            "POST",
            "/:second/replies",
            "observer",
            {"body": "Wrong topic", "parent_reply_id": ":reply"},
        ],
        [
            "POST",
            "/:id/replies",
            "observer",
            {"body": "Child", "parent_reply_id": ":reply"},
            "child",
        ],
        ["POST", "/:id/vote", "observer", {"value": 1}],
        ["POST", "/:id/vote", "observer", {"value": 0}],
        ["POST", "/:id/vote", "observer", {"value": 1}],
        ["POST", "/:id/vote", "observer", {"value": -1}],
        ["POST", "/replies/:reply/vote", "owner", {"value": 1}],
        ["DELETE", "/replies/:reply", "owner", None],
        ["DELETE", "/replies/:reply", "moderator", None],
        ["GET", "/:id/replies", "none", None],
        ["PUT", "/:id", "moderator", {"status": "locked"}],
        ["POST", "/:id/replies", "observer", {"body": "Too late"}],
        ["DELETE", "/:id", "observer", None],
        ["DELETE", "/:id", "moderator", None],
        ["GET", "/:id", "none", None],
    ]
    await compare_mounted_resource(
        "forum-thread",
        "createForumThreadRouter",
        "forum_threads.sql",
        FORUM_THREAD,
        cases,
        moderation_bond="forum-moderation",
    )
