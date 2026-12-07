"""Fly Sprites control, files, and command framing on a loopback server."""

import asyncio
import socket
from uuid import uuid4

import pytest
import uvicorn
from fastapi import FastAPI, Request, Response, WebSocket

from molecule_api.bond import BondRegistry
from molecule_api.bonds.sprites_sandbox import SpritesApiError, SpritesSandboxProvider
from molecule_api.code_sandbox import CodeSandbox, Sandbox


async def test_sprites_rest_websocket_and_prefix_contract():
    pytest.importorskip("websockets")
    token = uuid4().hex
    app = FastAPI()
    calls = []
    stored = {}
    name = "fixture-my-app"
    record = {"name": name, "status": "running", "url": "https://preview.example.test"}
    exists = False

    @app.api_route("/v1/sprites", methods=["GET", "POST"])
    async def index(request: Request):
        nonlocal exists
        assert request.headers.get("authorization") == f"Bearer {token}"
        if request.method == "POST":
            body = await request.json()
            calls.append(("create", body))
            if exists:
                return Response(status_code=409)
            exists = True
            return record
        assert request.query_params["prefix"] == "fixture-"
        if request.query_params.get("continuation_token"):
            return {"sprites": [{**record, "status": "warm"}], "has_more": False}
        return {
            "sprites": [{"name": "another-team"}],
            "has_more": True,
            "next_continuation_token": "next",
        }

    @app.api_route("/v1/sprites/{identifier}", methods=["GET", "DELETE"])
    async def sprite(request: Request, identifier: str):
        nonlocal exists
        assert request.headers.get("authorization") == f"Bearer {token}"
        assert identifier == name
        if not exists:
            return Response(status_code=404)
        if request.method == "DELETE":
            exists = False
            return Response(status_code=204)
        return record

    @app.post("/v1/sprites/{identifier}/policy/{policy}")
    async def update(request: Request, identifier: str, policy: str):
        assert request.headers.get("authorization") == f"Bearer {token}"
        assert identifier == name
        calls.append((policy, await request.json()))
        return Response(status_code=204)

    @app.api_route(
        "/v1/sprites/{identifier}/fs/{operation}", methods=["GET", "PUT", "DELETE"]
    )
    async def files(request: Request, identifier: str, operation: str):
        assert request.headers.get("authorization") == f"Bearer {token}"
        assert identifier == name and request.query_params["workingDir"] == "/"
        path = request.query_params["path"]
        if operation == "write":
            assert request.query_params["mkdirParents"] == "true"
            stored[path] = await request.body()
            return Response(status_code=204)
        if operation == "list" and path == "/workspace":
            return {"entries": [{"name": "sample", "isDir": False}]}
        if path not in stored:
            return Response(status_code=404)
        if operation == "delete":
            stored.pop(path)
            return Response(status_code=204)
        return Response(stored[path], media_type="application/octet-stream")

    @app.websocket("/v1/sprites/{identifier}/exec")
    async def command(websocket: WebSocket, identifier: str):
        assert websocket.headers.get("authorization") == f"Bearer {token}"
        assert identifier == name
        assert websocket.query_params.getlist("cmd") == ["sh", "-c", "echo fixture"]
        assert websocket.query_params["dir"] == "/workspace"
        assert websocket.query_params.getlist("env") == ["LANG=en"]
        await websocket.accept()
        await websocket.send_text('{"session_id":"fixture"}')
        await websocket.send_bytes(b"\x01fixture stdout")
        await websocket.send_bytes(b"\x02fixture stderr")
        await websocket.send_bytes(b"\x03\x07")
        await websocket.close()

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    base = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, log_level="critical", lifespan="off"))
    worker = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(5):
            while not server.started:
                await asyncio.sleep(0.01)
        provider = SpritesSandboxProvider(
            token=token,
            base_url=base,
            name_prefix="fixture-",
            url_auth="sprite",
            default_network_rules=[{"domain": "example.test", "action": "allow"}],
            extra_vite_allowed_hosts=[".example.test"],
        )
        bonds = CodeSandbox(BondRegistry())
        bonds.set_provider(provider)
        assert bonds.require_provider() is provider
        config = {
            "projectId": "My App",
            "env": {"LANG": "en"},
            "resources": {"cpu": 2, "memoryMB": 1024, "diskMB": 2048, "pidsLimit": 128},
        }
        sandbox = await provider.create(config)
        assert isinstance(sandbox, Sandbox) and sandbox.preview_url == record["url"]
        assert calls[:2] == [
            (
                "create",
                {
                    "name": name,
                    "url_settings": {"auth": "sprite"},
                    "wait_for_capacity": True,
                    "environment": {
                        "LANG": "en",
                        "VITE_ALLOWED_HOSTS": ".sprites.app,.example.test",
                    },
                    "config": {"cpus": 2, "ram_mb": 1024, "storage_gb": 2},
                },
            ),
            ("network", {"rules": [{"domain": "example.test", "action": "allow"}]}),
        ]
        assert (await provider.create(config)).id == name
        assert [item.status for item in await provider.list("fixture")] == ["sleeping"]
        await sandbox.set_resources({"memoryMB": 2048})
        assert calls[-1] == ("resources", {"memory": {"limit_mb": 2048}})
        await sandbox.write_file_bytes("/workspace/sample", b"\x00test\xff")
        assert await sandbox.read_file_bytes("/workspace/sample") == b"\x00test\xff"
        assert await sandbox.read_dir("/workspace") == [
            {"name": "sample", "type": "file"}
        ]
        await sandbox.delete_file("/workspace/sample")
        with pytest.raises(SpritesApiError) as missing:
            await sandbox.read_file("/workspace/sample")
        assert missing.value.status == 404
        assert await sandbox.exec(
            "echo fixture", {"cwd": "/workspace", "env": {"LANG": "en"}}
        ) == {
            "stdout": "fixture stdout",
            "stderr": "fixture stderr",
            "exitCode": 7,
        }
        with pytest.raises(ValueError, match="prefix"):
            await provider.destroy("another-team")
        await provider.destroy(name)
        await provider.destroy(name)
        assert await provider.get(name) is None
    finally:
        server.should_exit = True
        await asyncio.wait_for(worker, 5)
        listener.close()
