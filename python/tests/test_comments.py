"""Verify threaded comments, numbering and parent access through both database bonds."""

import asyncio
import json
import os
import secrets
import shutil
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.comment_service import CommentCreate, Comments, CommentUpdate
from molecule_api.server import ARTICLE, COMMENT, REACTION, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def _signup(client, username):
    signed = client.post(
        "/api/users", json={"username": username, "password": "valid-password"}
    )
    assert signed.status_code == 201
    client.cookies.clear()
    return {"Authorization": signed.headers["authorization"]}


async def test_parallel_comment_number_allocation_and_existing_imports(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [COMMENT])
    service = bonds.require("comment", as_type=Comments)
    ids = [str(uuid4()) for _ in range(12)]
    async with app.router.lifespan_context(app):
        comments = await asyncio.gather(
            *(
                service.create(
                    "issue",
                    parent,
                    None,
                    CommentCreate(body="Body", authorName="Guest"),
                )
                for parent in ids
            )
        )
        assert {item["number"] for item in comments} == set(range(1, 13))
        numbered = await service.read_numbered(comments[0]["number"])
        assert numbered == comments[0]
        assert await service.read_numbered(0) is None
        imported = await service.store.create(
            "comments",
            {"resourceType": "issue", "resourceId": ids[0], "body": "Imported"},
        )
        listed = await service.by_resource("issue", ids[0])
        assert listed["total"] == 2
        assert "number" not in next(
            item for item in listed["data"] if item["id"] == imported["id"]
        )
        assert await service.numbers.allocate(imported["id"]) == 13
        assert await service.numbers.allocate(imported["id"]) == 13


def test_comments_replies_and_article_author_moderation(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(
        bonds, [USER, ARTICLE, COMMENT, REACTION], allow_guest_comments=True
    )
    with TestClient(app) as client:
        owner = _signup(client, "owner")
        writer = _signup(client, "writer")
        stranger = _signup(client, "stranger")
        article = client.post(
            "/api/articles",
            headers=owner,
            json={"title": "Comment thread", "body": "Article", "status": "draft"},
        ).json()
        root = f"/api/article/{article['id']}/comments"
        article_url = "/api/articles/comment-thread"
        assert client.get(root).status_code == 404
        assert client.get(f"{root}/count", headers=writer).status_code == 404
        assert (
            client.post(
                root, headers=owner, json={"body": "Owner on draft"}
            ).status_code
            == 404
        )
        assert (
            client.put(
                article_url, headers=owner, json={"status": "published"}
            ).status_code
            == 200
        )
        assert client.get("/api/project/missing/comments").status_code == 404
        assert client.post(root, json={"body": "Missing name"}).status_code == 400
        posted = client.post(
            root, headers=writer, json={"body": "  Hello  ", "authorName": "Ignore"}
        )
        assert posted.status_code == 201
        thread = posted.json()
        assert thread["body"] == "Hello" and thread["number"] == 1
        assert thread["author"]["username"] == "writer" and thread["authorName"] is None
        thread_url = f"/api/comments/{thread['id']}"
        reply = client.post(
            root,
            json={"parentId": thread["id"], "body": "Reply", "authorName": "Guest"},
        )
        assert reply.status_code == 201
        assert reply.json()["number"] == 2 and reply.json()["userId"] is None
        assert reply.json()["authorName"] == "Guest"
        page = client.get(root, params={"order": "asc", "limit": 1}).json()
        assert page["total"] == 1 and page["data"] == [thread]
        replies = client.get(f"{thread_url}/replies").json()
        assert replies["data"] == [reply.json()]
        assert client.get(f"{root}/count").json() == {"count": 2}
        assert (
            client.put(
                thread_url, headers=stranger, json={"body": "Different author"}
            ).status_code
            == 403
        )
        edited = client.put(thread_url, headers=writer, json={"body": "Updated"}).json()
        assert edited["body"] == "Updated" and edited["editedAt"]
        assert edited["updatedAt"] > thread["updatedAt"]
        assert client.get(thread_url).json()["body"] == "Updated"
        assert client.delete(thread_url, headers=stranger).status_code == 403
        assert (
            client.put(article_url, headers=owner, json={"status": "draft"}).status_code
            == 200
        )
        assert client.get(thread_url, headers=writer).status_code == 404
        assert client.get(f"{thread_url}/replies").status_code == 404
        assert client.get(thread_url, headers=owner).status_code == 200
        assert client.delete(thread_url, headers=owner).status_code == 204
        assert client.get(f"{root}/count", headers=owner).json() == {"count": 0}

        assert (
            client.put(
                article_url, headers=owner, json={"status": "published"}
            ).status_code
            == 200
        )
        guest = client.post(
            root, json={"body": "A second thread", "authorName": "Guest"}
        ).json()
        assert client.delete(article_url, headers=owner).status_code == 204
        service = bonds.require("comment", as_type=Comments)
        assert client.portal is not None
        assert client.portal.call(service.read, guest["id"]) is None


def test_comment_rate_limits_scope_authenticated_accounts(resource_database):
    bonds = _bonds(resource_database)
    bonds.bond("rate-limit", MemoryRateLimit(RateLimitOptions(maximum=1)))
    with TestClient(create_app(bonds, [USER, COMMENT])) as client:
        first = _signup(client, "first")
        second = _signup(client, "second")
        parent = "/api/project/example/comments"
        assert (
            client.post(
                parent, json={"authorName": "Guest", "body": "Guest post"}
            ).status_code
            == 401
        )
        data = {"body": "I can comment"}
        created = client.post(parent, headers=first, json=data)
        assert created.status_code == 201
        assert created.headers["ratelimit-remaining"] == "0"
        denied = client.post(parent, headers=first, json=data)
        assert denied.status_code == 429
        assert denied.headers["retry-after"]
        assert denied.json()["errorKey"] == "rateLimit.error.tooManyRequests"
        assert client.post(parent, headers=second, json=data).status_code == 201
        comment_url = f"/api/comments/{created.json()['id']}"
        assert client.put(comment_url, headers=first, json=data).status_code == 200
        assert client.delete(comment_url, headers=first).status_code == 429



def test_comment_specific_errors_and_missing_replies(resource_database, monkeypatch):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, COMMENT])
    with TestClient(app) as client:
        author = _signup(client, "route-contract")
        assert client.get(f"/api/comments/{uuid4()}/replies").status_code == 404
        assert client.get("/api/project/%20/comments").status_code == 400
        root = "/api/project/example/comments"
        too_long = client.post(root, headers=author, json={"body": "🗨" * 10_001})
        assert too_long.status_code == 400
        assert too_long.json() == {
            "error": "body: Too big: expected string to have <=10000 characters",
            "errorKey": "comment.error.validationFailed",
        }
        created = client.post(root, headers=author, json={"body": "\ufeffHello\ufeff"})
        assert created.status_code == 201 and created.json()["body"] == "Hello"
        assert client.get(root, params={"limit": 0}).json()["limit"] == 1
        assert client.get(root, params={"limit": 500}).json()["limit"] == 100
        comment = bonds.require("comment", as_type=Comments)

        async def unavailable(*_args):
            raise RuntimeError("private comment storage fixture")

        monkeypatch.setattr(comment, "count", unavailable)
        response = client.get(f"{root}/count")
        assert response.status_code == 500
        assert response.json() == {
            "error": "Failed to count comments", "errorKey": "comment.error.countFailed",
        }


async def test_comment_validation_matches_companion_typescript_schema():
    node = shutil.which("node")
    root = Path(__file__).resolve().parents[2]
    source = root / "packages/api/resources/comment/src/validation.ts"
    oracle = Path(os.getenv("MOLECULE_TEST_COMMENTS_JS_DIR", str(source.parents[1])))
    if (
        node is None or not source.is_file()
        or not oracle.joinpath("node_modules/zod/package.json").is_file()
    ):
        pytest.skip("Node, original comment source, and a compatible Zod installation are required")
    installed = json.loads(oracle.joinpath("node_modules/zod/package.json").read_text())
    locked = json.loads(root.joinpath("package-lock.json").read_text())["packages"]
    assert installed["version"] == locked["node_modules/zod"]["version"]
    samples = [
        {"body": "  normal \ufeff", "extra": True},
        {"body": "\ufeff"},
        {"body": "🗨" * 5_000},
        {"body": "🗨" * 5_001},
        {"body": "Note", "authorName": "😀" * 60},
        {"body": "Note", "authorName": "😀" * 61},
        {"body": "Note", "authorName": None},
        {"body": "Note", "parentId": None},
        {"body": "Note", "parentId": "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"},
        {"body": "Note", "parentId": "03029aba-dd20-9df4-9acf-b688dc566088"},
        {"body": "Note", "parentId": "03029aba-dd20-4df4-9acf-b688dc566088"},
    ]
    script = """
      import {registerHooks} from 'node:module';
      import {readFileSync} from 'node:fs';
      registerHooks({resolve(name, context, next) {
        return next(name, name === 'zod' ? {...context, parentURL: process.argv[2]} : context);
      }});
      const {createCommentSchema, updateCommentSchema} = await import(process.argv[1]);
      const samples = JSON.parse(readFileSync(0, 'utf8'));
      process.stdout.write(JSON.stringify([createCommentSchema, updateCommentSchema].map(
        model => samples.map(sample => model.safeParse(sample).success))));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, source.as_uri(),
        oracle.joinpath("package.json").as_uri(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env={},
    )
    data, _ = await asyncio.wait_for(child.communicate(json.dumps(samples).encode()), 10)
    assert child.returncode == 0
    native = []
    for model in (CommentCreate, CommentUpdate):
        results = []
        for sample in samples:
            try:
                model.model_validate(sample)
            except ValidationError:
                results.append(False)
            else:
                results.append(True)
        native.append(results)
    assert native == json.loads(data)
