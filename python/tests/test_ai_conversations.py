"""Project authorization, SSE frames, and transactional chat history."""

import asyncio
import json
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.http import ApiError
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.conversations import Conversations
from molecule_api.resources.projects import ProjectCreate, Projects
from molecule_api.server import AI_CONVERSATION, PROJECT, USER, create_app


class ChatFixture:
    name = "fixture"

    def __init__(self):
        self.requests = []

    async def chat(self, params):
        self.requests.append(params)
        yield {"type": "text", "content": "First "}
        yield {
            "type": "tool_use",
            "name": "lookup",
            "id": "tool-a",
            "input": {"term": "rain"},
        }
        yield {"type": "text", "content": "answer"}
        yield {"type": "done", "usage": {"inputTokens": 34, "outputTokens": 6}}


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def _frames(response):
    return [
        json.loads(line.removeprefix("data: "))
        for line in response.text.splitlines()
        if line.startswith("data: ")
    ]


def test_project_chat_rest_contract_and_rate_limits(resource_database):
    bonds = _bonds(resource_database)
    bonds.bond("rate-limit", MemoryRateLimit(RateLimitOptions(maximum=3)))
    app = create_app(bonds, [USER, PROJECT, AI_CONVERSATION])
    with TestClient(app) as client:
        owner, outsider = [
            {
                "Authorization": client.post(
                    "/api/users",
                    json={"username": name, "password": "valid-password"},
                ).headers["authorization"]
            }
            for name in ("chat-owner", "chat-other")
        ]
        client.cookies.clear()
        project = client.post(
            "/api/projects",
            headers=owner,
            json={"name": "Chat demo", "projectType": "api"},
        )
        assert project.status_code == 201
        route = "/api/projects/" + project.json()["id"] + "/chat"
        denied = client.get(route)
        assert (
            denied.status_code == 401
            and denied.json()["errorKey"] == "conversation.error.unauthorized"
        )
        for method in ("GET", "POST", "DELETE"):
            response = client.request(
                method, route, headers=outsider, json={"message": "blocked"}
            )
            assert response.status_code == 403
            assert response.json()["errorKey"] == "conversation.error.forbidden"
        assert client.get(route, headers=owner).json() == {"messages": []}

        unconfigured = client.post(
            route, headers=owner, json={"message": "Retain this prompt"}
        )
        assert unconfigured.status_code == 200
        assert unconfigured.headers["content-type"].startswith("text/event-stream")
        first, error, finished = _frames(unconfigured)
        assert error["errorKey"] == "conversation.error.aiNotConfigured"
        assert finished == {"type": "done"}
        assert (
            client.get(route, headers=owner).json()["messages"][0]["content"]
            == "Retain this prompt"
        )

        fixture = ChatFixture()
        bonds.bond("ai", fixture)
        response = client.post(
            route,
            headers=owner,
            json={
                "message": "Read this file",
                "model": "test-model",
                "attachments": [
                    {
                        "mediaType": "application/pdf",
                        "data": "Zml4dHVyZQ==",
                        "filename": "example.pdf",
                    },
                    {
                        "mediaType": "text/plain",
                        "data": "Zml4dHVyZQ==",
                        "filename": "example.txt",
                    },
                ],
            },
        )
        assert response.status_code == 200
        frames = _frames(response)
        assert frames[0] == first
        assert [event["type"] for event in frames] == [
            "conversation",
            "text",
            "tool_use",
            "text",
            "done",
            "done",
        ]
        assert frames[-2]["usage"] == {"inputTokens": 34, "outputTokens": 6}
        params = fixture.requests[0]
        assert params["model"] == "test-model" and params["stream"] is True
        assert params["messages"][-1]["content"] == [
            {"type": "text", "text": "Read this file"},
            {
                "type": "document",
                "mediaType": "application/pdf",
                "data": "Zml4dHVyZQ==",
                "filename": "example.pdf",
            },
            {"type": "text", "text": "[Unsupported attachment: example.txt]"},
        ]
        history = client.get(route, headers=owner).json()["messages"]
        assert [message["role"] for message in history] == ["user", "user", "assistant"]
        assert history[-1]["content"] == "First answer"
        assert history[-1]["toolCalls"] == [
            {"id": "tool-a", "name": "lookup", "input": {"term": "rain"}}
        ]
        assert "attachments" not in history[1]
        assert client.post(route, headers=owner, json={}).status_code == 400
        limited = client.post(
            route, headers=owner, json={"message": "Past the rate limit"}
        )
        assert limited.status_code == 429 and "retry-after" in limited.headers
        assert len(fixture.requests) == 1
        assert (
            client.delete(
                route, headers=owner, params={"conversationId": str(uuid4())}
            ).status_code
            == 204
        )
        assert client.get(route, headers=owner).json()["messages"] == history
        assert client.delete(route, headers=owner).status_code == 204
        assert client.get(route, headers=owner).json() == {"messages": []}


async def test_concurrent_prompts_and_responses_and_legacy_targeted_clear(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [PROJECT, AI_CONVERSATION])
    service = bonds.require("ai-conversation", as_type=Conversations)
    projects = bonds.require("project", as_type=Projects)
    owner = str(uuid4())
    async with app.router.lifespan_context(app):
        await service.store.create(
            "users", {"id": owner, "username": "concurrent-chat-owner"}
        )
        project = await projects.create(
            owner, ProjectCreate(name="Concurrent", projectType="api")
        )
        project_id = project["id"]

        async def exchange(number):
            row = await service.begin(project_id, owner, f"Question {number}")
            await service.record_response(row, f"Response {number}", [])
            return row["id"]

        identifiers = await asyncio.gather(*(exchange(number) for number in range(12)))
        assert len(set(identifiers)) == 1
        single = await service.get(project_id)
        assert len(single["messages"]) == 24
        assert {row["content"] for row in single["messages"]} == {
            f"{role} {number}"
            for number in range(12)
            for role in ("Question", "Response")
        }
        extra = await service.store.create(
            "conversations",
            {"projectId": project_id, "messages": [], "aiContext": {}},
        )
        with pytest.raises(ApiError) as error:
            await service.clear(project_id, owner, None)
        assert error.value.status == 400
        assert error.value.key == "conversation.error.idRequired"
        assert await service.clear(project_id, owner, extra["id"]) == extra["id"]
        assert await service.clear(project_id, owner, None) == single["id"]
        await service.record_response(single, "A response from before clear", [])
        assert await service.get(project_id) is None
