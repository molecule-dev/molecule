"""Project authorization, SSE frames, and transactional chat history."""

import asyncio
import json
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.http import ApiError
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.conversations import ConversationRoutes, Conversations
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
    routes = ConversationRoutes(
        bonds.require("ai-conversation"), app.state.sessions, AI(bonds)
    )
    app.add_api_route(
        "/api/projects/{project_id}/conversation", routes.read, methods=["GET"]
    )
    app.add_api_route(
        "/api/projects/{project_id}/conversation", routes.update, methods=["PATCH"]
    )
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
        context_path = route.removesuffix("/chat") + "/conversation"
        assert (
            client.patch(
                context_path, headers=outsider, json={"aiContext": {}}
            ).status_code
            == 403
        )
        context = client.patch(
            context_path,
            headers=owner,
            json={"aiContext": {"system": "Project instructions"}},
        )
        assert context.json()["aiContext"] == {"system": "Project instructions"}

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
        assert params["system"] == "Project instructions"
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
        assert client.get(context_path, headers=owner).json()["messages"] == history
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


async def test_original_streaming_conversation_routes(run_original_resource_database):
    result = await run_original_resource_database(
        "ai-conversation",
        r"""
        const {default:express} = await import('express');
        const {bond} = await import('@molecule/api-bond');
        const {setProvider} = await import('@molecule/api-ai');
        const owner = '11111111-2222-4555-8222-111111111111';
        const outsider = '22222222-3333-4555-8222-222222222222';
        await database.create('users', {id:owner,username:'conversation-owner'});
        const {data:project} = await database.create('projects', {userId:owner,name:'Chat',slug:'chat'});
        const budgets = new Map();
        let limit = 3;
        bond('rate-limit', {consume:async key => {
          const used = (budgets.get(key) ?? 0) + 1;
          budgets.set(key, used);
          return {allowed:used <= limit,total:limit,remaining:Math.max(0,limit-used),resetAt:new Date(Date.now()+60000),retryAfter:60};
        }});
        const app = express();
        app.use(express.json());
        app.use((req,res,next) => {
          if (req.get('x-fixture-persona')) res.locals.session = {
            userId:req.get('x-fixture-persona') === 'owner' ? owner : outsider,
          };
          next();
        });
        for (const route of provider.routes) {
          app[route.method]('/api'+route.path,
            ...route.middlewares.map(name=>provider.requestHandlerMap[name]),
            provider.requestHandlerMap[route.handler]);
        }
        app.get('/api/projects/:projectId/conversation',provider.read);
        app.patch('/api/projects/:projectId/conversation',provider.update);
        const server = app.listen(0,'127.0.0.1');
        try {
          await new Promise((resolve,reject) => { server.once('listening',resolve);server.once('error',reject); });
          const origin = 'http://127.0.0.1:'+server.address().port+'/api/projects/'+project.id;
          const call = async (method,path,persona,body) => {
            const headers = {'content-type':'application/json'};
            if (persona) headers['x-fixture-persona']=persona;
            return fetch(origin+path,{method,headers,body:JSON.stringify(body)});
          };
          const parseFrames = async response => (await response.text()).split('\n')
            .filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
          const denied = [];
          for (const [method,persona] of [['GET',null],['GET','outsider'],['POST','outsider'],['DELETE','outsider']]) {
            const response = await call(method,'/chat',persona,method==='POST'?{message:'blocked'}:undefined);
            denied.push([response.status,(await response.json()).errorKey]);
          }
          const empty = await (await call('GET','/chat','owner')).json();
          const unavailable = await call('POST','/chat','owner',{message:'Retain this prompt'});
          const initial = await parseFrames(unavailable);
          const context = {system:'Project instructions'};
          const patched = await (await call('PATCH','/conversation','owner',{aiContext:context})).json();
          const requests = [];
          setProvider({name:'fixture',async *chat(params) {
            requests.push(params);
            yield {type:'text',content:'First '};
            yield {type:'tool_use',name:'lookup',id:'tool-a',input:{term:'rain'}};
            yield {type:'text',content:'answer'};
            yield {type:'done',usage:{inputTokens:34,outputTokens:6}};
          }});
          const response = await call('POST','/chat','owner',{
            message:'Read this file',model:'test-model',attachments:[
              {mediaType:'application/pdf',data:'Zml4dHVyZQ==',filename:'example.pdf'},
              {mediaType:'text/plain',data:'Zml4dHVyZQ==',filename:'example.txt'},
            ],
          });
          const frames = await parseFrames(response);
          const history = await (await call('GET','/chat','owner')).json();
          const read = await (await call('GET','/conversation','owner')).json();
          const invalid = await call('POST','/chat','owner',{});
          const limited = await call('POST','/chat','owner',{message:'Past the limit'});
          const unmatched = await call('DELETE','/chat?conversationId=not-a-uuid','owner');
          const unchanged = await (await call('GET','/chat','owner')).json();
          const cleared = await call('DELETE','/chat','owner');
          const after = await (await call('GET','/chat','owner')).json();
          limit = 20;
          const simultaneous = await Promise.all(Array.from({length:6}, async (_,index) => {
            const reply = await call('POST','/chat','owner',{message:'Question '+index});
            const events = await parseFrames(reply);
            return [reply.status,events[0].id];
          }));
          const concurrent = await (await call('GET','/chat','owner')).json();
          const records = await database.findMany('conversations');
          const {data:legacy} = await database.create('conversations',{projectId:project.id,messages:'[]',aiContext:'{}'});
          const ambiguous = await call('DELETE','/chat','owner');
          const target = await call('DELETE','/chat?conversationId='+legacy.id,'owner');
          console.log(JSON.stringify({denied,empty,unavailable:[unavailable.status,initial[1],initial[2]],
            stream:[response.status,response.headers.get('cache-control'),response.headers.get('x-accel-buffering')],
            frames:frames.slice(1),sameConversation:frames[0].id===initial[0].id,
            requests:requests.slice(0,1),context:patched.aiContext, read:read.messages.length,
            history:history.messages.map(({timestamp,...message})=>message),
            invalid:[invalid.status,(await invalid.json()).errorKey],limit:[limited.status,Boolean(limited.headers.get('retry-after'))],
            clear:[unmatched.status,unchanged.messages.length,cleared.status,after.messages],
            concurrent:[simultaneous.every(([status])=>status===200),new Set(simultaneous.map(([,id])=>id)).size,
              records.length,concurrent.messages.filter(row=>row.role==='user').map(row=>row.content).sort(),
              concurrent.messages.filter(row=>row.role==='assistant').length],
            legacy:[ambiguous.status,(await ambiguous.json()).errorKey,target.status],
          }));
        } finally { await new Promise(resolve=>server.close(resolve));await pool.end(); }
        """,
        ("users.sql", "projects.sql", "conversations.sql"),
        {},
    )
    assert result["denied"] == [
        [401, "conversation.error.unauthorized"],
        *([[403, "conversation.error.forbidden"]] * 3),
    ]
    assert result["empty"] == {"messages": []}
    assert result["unavailable"] == [
        200,
        {
            "type": "error",
            "message": "AI provider not configured",
            "errorKey": "conversation.error.aiNotConfigured",
        },
        {"type": "done"},
    ]
    assert result["stream"] == [200, "no-cache", "no"]
    assert result["sameConversation"] and result["read"] == 3
    assert result["context"] == {"system": "Project instructions"}
    assert len(result["requests"]) == 1
    params = result["requests"][0]
    assert params == {
        "system": "Project instructions",
        "model": "test-model",
        "stream": True,
        "messages": [
            {"role": "user", "content": "Retain this prompt"},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Read this file"},
                    {
                        "type": "document",
                        "mediaType": "application/pdf",
                        "data": "Zml4dHVyZQ==",
                        "filename": "example.pdf",
                    },
                    {"type": "text", "text": "[Unsupported attachment: example.txt]"},
                ],
            },
        ],
    }
    assert result["frames"] == [
        {"type": "text", "content": "First "},
        {
            "type": "tool_use",
            "name": "lookup",
            "id": "tool-a",
            "input": {"term": "rain"},
        },
        {"type": "text", "content": "answer"},
        {"type": "done", "usage": {"inputTokens": 34, "outputTokens": 6}},
        {"type": "done"},
    ]
    assert result["history"] == [
        {"role": "user", "content": "Retain this prompt"},
        {"role": "user", "content": "Read this file"},
        {
            "role": "assistant",
            "content": "First answer",
            "toolCalls": [
                {"id": "tool-a", "name": "lookup", "input": {"term": "rain"}},
            ],
        },
    ]
    assert result["invalid"] == [400, "conversation.error.messageRequired"]
    assert result["limit"] == [429, True]
    assert result["clear"] == [204, 3, 204, []]
    assert result["concurrent"] == [True, 1, 1, [f"Question {i}" for i in range(6)], 6]
    assert result["legacy"] == [400, "conversation.error.idRequired", 204]
