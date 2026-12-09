"""Resource route adapters and CRUD through FastAPI and both database bonds."""

from datetime import UTC, datetime, timedelta
from typing import Annotated
from uuid import uuid4

import httpx
from fastapi import FastAPI
from fastapi.responses import Response
from pydantic import Field

from molecule_api.bonds.credentials import JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.database import DataStore
from molecule_api.http import ApiError
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resource import (
    BaseProps,
    RequestHandlerOptions,
    Resource,
    ResourceCRUD,
    ResourceResponse,
    authenticate_resource_route,
    create_request_handler,
    get_param_id,
    get_user_id,
    query_limit,
    query_offset,
    query_string,
    rate_limit_resource_route,
    respond_error,
    send_forbidden,
)
from molecule_api.resource_schema import (
    ResourceSchema,
    partial,
    pick,
    response_schema,
    safe_parse,
    validate,
)
from molecule_api.session import AuthOptions, Sessions


class Note(BaseProps):
    title: Annotated[str, Field(min_length=2, max_length=32)]
    description: str = ""


def test_resource_schema_partial_pick_and_response_shapes():
    patch = partial(Note)
    assert validate(patch, {}).model_dump(exclude_unset=True) == {}
    assert not safe_parse(patch, {"title": "x"})["success"]
    selected = pick(Note, "title")
    assert not safe_parse(selected, {})["success"]
    assert validate(
        selected, {"title": "A note", "description": "other"}
    ).model_dump() == {"title": "A note"}
    contract = response_schema(selected)
    assert validate(
        contract, {"statusCode": 200, "body": [{"title": "A note"}]}
    ).model_dump() == {
        "statusCode": 200,
        "body": [{"title": "A note"}],
    }
    assert (
        validate(
            ResourceSchema, {"name": "Note", "tableName": "notes", "schema": Note}
        ).table_name
        == "notes"
    )
    assert query_string("  words ") == "words" and query_string(["a"]) is None
    assert (
        query_limit("900 ", 50) == 50
        and query_limit("0") == 1
        and query_limit("text") is None
    )
    assert query_offset("-4") == 0 and query_offset("9.9") == 9


async def test_resource_rest_adapters_and_crud(resource_database):
    database = resource_database
    await database.open()
    try:
        kind = "TIMESTAMPTZ" if database.provider == "postgresql" else "TEXT"
        await database.query(
            f"""CREATE TABLE notes (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
                "createdAt" {kind} NOT NULL, "updatedAt" {kind} NOT NULL
            )"""
        )
        store = DataStore(database)
        crud = ResourceCRUD(Resource("Note", "notes", Note), store)
        app = FastAPI()

        def incoming(request):
            assert request.request.url.path == "/notes"
            incoming = request.body if isinstance(request.body, dict) else {}
            if "reject" in incoming:
                return send_forbidden()
            return {"body": {**incoming, "title": incoming.get("head")}}

        async def created(response, request):
            if response.status_code != 201:
                return response
            assert request.body["head"] == request.body["title"]
            return ResourceResponse(201, response.body, {"X-Adapter": "example"})

        async def create(request):
            return await crud.create(request.body)

        async def listing(request):
            return await crud.query(request.query)

        async def read(request):
            return await crud.read(get_param_id(request))

        async def patch(request):
            return await crud.update(get_param_id(request), request.body)

        async def delete(request):
            return await crud.delete(get_param_id(request))

        app.add_api_route(
            "/notes",
            create_request_handler(
                create, options=RequestHandlerOptions(incoming, created)
            ),
            methods=["POST"],
        )
        app.add_api_route("/notes", create_request_handler(listing), methods=["GET"])
        for name, action in (("GET", read), ("PATCH", patch), ("DELETE", delete)):
            app.add_api_route(
                "/notes/{id}", create_request_handler(action), methods=[name]
            )
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://resource.test"
        ) as client:
            rejected = await client.post("/notes", json={"reject": True})
            assert rejected.status_code == 403
            invalid = await client.post("/notes", json={"head": "x"})
            assert invalid.status_code == 400 and invalid.json()["error"].startswith(
                "title:"
            )
            invalid_json = await client.post(
                "/notes", content=b"{", headers={"Content-Type": "application/json"}
            )
            assert invalid_json.status_code == 400
            supplied_id = str(uuid4())
            saved = await client.post(
                "/notes",
                json={
                    "head": "Old title",
                    "id": supplied_id,
                    "createdAt": "bogus",
                    "updatedAt": "bogus",
                },
            )
            assert saved.status_code == 201 and saved.headers["X-Adapter"] == "example"
            props = saved.json()["props"]
            assert (
                props["id"] != supplied_id and props["createdAt"] == props["updatedAt"]
            )
            path = f"/notes/{props['id']}"
            assert (await client.get(path)).json()["props"] == props
            update = await client.patch(
                path, json={"title": "New title", "id": supplied_id}
            )
            assert (
                update.status_code == 200
                and update.json()["props"]["title"] == "New title"
            )
            assert (await client.get(path)).json()["props"]["id"] == props["id"]
            assert (await client.patch(path, json={"title": None})).status_code == 400
            after = (
                datetime.fromisoformat(props["createdAt"]) - timedelta(milliseconds=1)
            ).isoformat()
            before = (
                datetime.fromisoformat(props["createdAt"]) + timedelta(milliseconds=1)
            ).isoformat()
            query = await client.get(
                "/notes",
                params={
                    "after[createdAt]": after,
                    "before[createdAt]": before,
                    "limit": "1",
                    "orderBy": "createdAt",
                },
            )
            assert query.status_code == 200 and [row["id"] for row in query.json()] == [
                props["id"]
            ]
            invalid_query = await client.get("/notes", params={"limit": "-1"})
            assert (
                invalid_query.status_code == 400
                and "Query.limit" in invalid_query.json()["error"]
            )
            repeated = await client.get(
                "/notes", params=[("limit", "1"), ("limit", "2")]
            )
            assert repeated.status_code == 400
            assert (await client.patch(path, json=["wrong shape"])).status_code == 400
            assert (await client.delete(path)).json() == {"props": {"id": props["id"]}}
            assert (await client.delete(path)).status_code == 404
            assert (await client.get(path)).status_code == 404
    finally:
        await database.close()


async def test_resource_authentication_rate_headers_and_fallthrough(resource_database):
    database = resource_database
    await database.open()
    try:
        await database.query(
            'CREATE TABLE devices (id TEXT PRIMARY KEY, "userId" TEXT NOT NULL)'
        )
        store = DataStore(database)
        session_key = uuid4().hex + uuid4().hex
        user, device = str(uuid4()), str(uuid4())
        await store.create("devices", {"id": device, "userId": user})
        sessions = Sessions(
            store, JwtSessionTokens(session_key, session_key, "HS256"), AuthOptions()
        )
        token = sessions.issue(sessions.claims(user, device))
        limiter = MemoryRateLimit(RateLimitOptions(maximum=1))
        app = FastAPI()

        async def welcome(request):
            return ResourceResponse(200, {"actor": get_user_id(request)})

        async def next_endpoint(_request):
            return Response(status_code=204, headers={"X-Next": "yes"})

        def unexpected(_request):
            error = RuntimeError("internal fixture failure")
            return respond_error(
                error,
                ResourceResponse(
                    500, {"error": "Unexpected", "errorKey": "fixture.error"}
                ),
            )

        def tagged(_request):
            raise ApiError(
                503,
                "config.notConfigured",
                "Configure the test integration.",
                headers={"Retry-After": "2"},
            )

        def unhandled(_request):
            raise RuntimeError("private fixture detail")

        authorized = authenticate_resource_route(
            rate_limit_resource_route(welcome, limiter, "fixture", actor=get_user_id)
        )
        app.add_api_route(
            "/private", create_request_handler(authorized, sessions=sessions)
        )
        app.add_api_route(
            "/skip", create_request_handler(lambda _: None, fallback=next_endpoint)
        )
        app.add_api_route("/tagged", create_request_handler(tagged))
        app.add_api_route("/unexpected", create_request_handler(unexpected))
        app.add_api_route("/unhandled", create_request_handler(unhandled))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://resource.test"
        ) as client:
            missing = await client.get("/private", headers={"X-User-Id": user})
            assert missing.status_code == 401
            headers = {"Authorization": f"Bearer {token}"}
            admitted = await client.get("/private", headers=headers)
            assert (
                admitted.json() == {"actor": user}
                and admitted.headers["RateLimit-Limit"] == "1"
            )
            limited = await client.get("/private", headers=headers)
            assert (
                limited.status_code == 429
                and limited.headers["RateLimit-Remaining"] == "0"
            )
            assert int(limited.headers["RateLimit-Reset"]) >= int(
                datetime.now(UTC).timestamp()
            )
            assert limited.json()["errorKey"] == "rateLimit.error.tooManyRequests"
            skipped = await client.get("/skip")
            assert skipped.status_code == 204 and skipped.headers["X-Next"] == "yes"
            unavailable = await client.get("/tagged")
            assert (
                unavailable.status_code == 503
                and unavailable.headers["Retry-After"] == "2"
            )
            assert unavailable.json()["errorKey"] == "config.notConfigured"
            failure = await client.get("/unexpected")
            assert (
                failure.status_code == 500 and failure.json()["error"] == "Unexpected"
            )
            fallback_response = await client.get("/unhandled")
            assert fallback_response.status_code == 500
            assert fallback_response.json() == {
                "error": "Unknown error.",
                "errorKey": "resource.error.unknownError",
            }
    finally:
        await database.close()
