"""Fly Sprites control, files, and command framing on a loopback server."""

import asyncio
import io
import os
import shlex
import shutil
import socket
import subprocess
import tarfile
from uuid import uuid4

import pytest
import uvicorn
from fastapi import FastAPI, Request, Response, WebSocket
from molecule_api.bond import BondRegistry
from molecule_api.bonds.sprites_sandbox import (
    SPRITES_ACCESS_SHIM_PATH,
    SPRITES_ACCESS_SHIM_SOURCE,
    SpritesApiError,
    SpritesSandboxProvider,
    ensure_service,
    map_sprite_status,
    render_platform_env,
    sprite_name_for,
)
from molecule_api.code_sandbox import CodeSandbox, Sandbox


async def test_sprites_rest_websocket_and_prefix_contract(run_original_provider):
    pytest.importorskip("websockets")
    token = uuid4().hex
    app = FastAPI()
    calls = []
    stored = {}
    name = "fixture-my-app"
    record = {"name": name, "status": "running", "url": "https://preview.example.test"}
    exists = False
    probe_names = set()
    canary_code = 7
    witness_code = 0
    definition = None
    service_calls = []

    @app.api_route("/v1/sprites", methods=["GET", "POST"])
    async def index(request: Request):
        nonlocal exists
        assert request.headers.get("authorization") == f"Bearer {token}"
        if request.method == "POST":
            body = await request.json()
            if body["name"].startswith("fixture-egress-probe-"):
                assert body == {
                    "name": body["name"],
                    "url_settings": {"auth": "sprite"},
                    "wait_for_capacity": True,
                }
                probe_names.add(body["name"])
                return {"name": body["name"], "status": "running"}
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
        if identifier in probe_names:
            assert request.method == "DELETE"
            probe_names.remove(identifier)
            return Response(status_code=204)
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
        assert identifier == name or identifier in probe_names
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

    @app.api_route(
        "/v1/sprites/{identifier}/services/{service}", methods=["GET", "PUT", "DELETE"]
    )
    async def reconcile(request: Request, identifier: str, service: str):
        nonlocal definition
        assert request.headers.get("authorization") == f"Bearer {token}"
        assert identifier == name and service == "vite"
        if request.method == "GET":
            return definition if definition else Response(status_code=404)
        service_calls.append(request.method)
        if request.method == "DELETE":
            definition = None
            return Response(status_code=204)
        definition = await request.json()
        assert definition["http_port"] in {5173, 5174, 5175}
        return Response('{"type":"complete"}\n', media_type="application/x-ndjson")

    @app.post("/v1/sprites/{identifier}/services/{service}/stop")
    async def stop_service(request: Request, identifier: str, service: str):
        assert request.headers.get("authorization") == f"Bearer {token}"
        assert identifier == name and service == "vite"
        service_calls.append("stop")
        return Response(status_code=204)

    @app.websocket("/v1/sprites/{identifier}/exec")
    async def command(websocket: WebSocket, identifier: str):
        assert websocket.headers.get("authorization") == f"Bearer {token}"
        argv = websocket.query_params.getlist("cmd")
        await websocket.accept()
        if identifier in probe_names:
            assert argv[:4] == ["curl", "-sI", "--max-time", "8"]
            assert argv[4] in {"https://example.test", "https://example.com"}
            exit_code = (
                canary_code if argv[4] == "https://example.com" else witness_code
            )
            await websocket.send_bytes(bytes((3, exit_code)))
            await websocket.close()
            return
        assert identifier == name and argv[:2] == ["sh", "-c"]
        script = argv[2]
        if script.startswith("umask 077"):
            assert "/etc/mol/env" in script and "chmod 600" in script
            payload = bytearray()
            while (frame := await websocket.receive_bytes()) != b"\x04":
                assert frame[0] == 0
                payload.extend(frame[1:])
            calls.append(("platform", payload.decode()))
            await websocket.send_bytes(b"\x03\x00")
            await websocket.close()
            return
        if script.startswith("mkdir -p --"):
            argv = shlex.split(script)
            assert argv[3] == "/workspace/import files"
            assert argv[-2:] == ["--no-same-owner", "--no-same-permissions"]
            path = argv[7]
            assert path.startswith("/tmp/mol-import-")
            with tarfile.open(fileobj=io.BytesIO(stored[path])) as archive:
                (member,) = archive.getmembers()
                assert member.name == "file.txt"
                assert member.mode == 0o644 and member.uid == member.gid == 0
                assert archive.extractfile(member).read() == b"data"
            calls.append(("import", path))
            await websocket.send_bytes(b"\x03\x00")
            await websocket.close()
            return
        assert script == "echo fixture"
        assert websocket.query_params["dir"] == "/workspace"
        assert websocket.query_params.getlist("env") == ["LANG=en"]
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
            egress_propagation_ms=0,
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
        assert calls[:3] == [
            (
                "create",
                {
                    "name": name,
                    "url_settings": {"auth": "sprite"},
                    "wait_for_capacity": True,
                    "environment": {"LANG": "en"},
                    "config": {"cpus": 2, "ram_mb": 1024, "storage_gb": 2},
                },
            ),
            (
                "platform",
                f"export LANG='en'\nexport VITE_ALLOWED_HOSTS='.sprites.app,.example.test'\nexport NODE_OPTIONS='--require {SPRITES_ACCESS_SHIM_PATH}'\n",
            ),
            ("network", {"rules": [{"domain": "example.test", "action": "allow"}]}),
        ]
        assert stored[SPRITES_ACCESS_SHIM_PATH].decode() == SPRITES_ACCESS_SHIM_SOURCE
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
        original = io.BytesIO()
        with tarfile.open(fileobj=original, mode="w:gz") as archive:
            member = tarfile.TarInfo("file.txt")
            member.size, member.mode, member.uid, member.gid = 4, 0o4644, 42, 42
            archive.addfile(member, io.BytesIO(b"data"))

        async def archive_stream():
            yield original.getvalue()

        await sandbox.import_files("/workspace/import files", archive_stream())
        assert calls[-1][0] == "import" and calls[-1][1] not in stored
        service = {
            "name": "vite",
            "cmd": "node",
            "args": ["app.js"],
            "dir": "/workspace",
            "env": {"LANG": "en"},
            "httpPort": 5173,
        }
        await ensure_service(sandbox, service)
        await ensure_service(sandbox, service)
        await ensure_service(sandbox, {**service, "httpPort": 5174})
        assert service_calls == ["PUT", "stop", "DELETE", "PUT"]
        assert definition["http_port"] == 5174
        fixtures = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
        if fixtures:
            native = await run_original_provider(
                "bonds/code-sandbox/flyio-sprites",
                """
                const { SpritesClient } = await import('@fly/sprites');
                const client = new SpritesClient(data.token, {baseURL: data.base});
                const sprite = client.sprite(data.name);
                await provider.ensureService(sprite, data.spec);
                const actual = await sprite.getService('vite');
                console.log(JSON.stringify({port: actual.httpPort, env: actual.env}));
                """,
                {
                    "base": base,
                    "token": token,
                    "name": name,
                    "spec": {**service, "httpPort": 5175},
                },
                fixtures=(fixtures,),
            )
            assert native == {"port": 5175, "env": service["env"]}
            assert service_calls[-3:] == ["stop", "DELETE", "PUT"]
            assert definition["http_port"] == 5175
        assert (await provider.verify_egress())["state"] == "filtered"
        assert not probe_names
        canary_code = 0
        assert (await provider.verify_egress())["state"] == "open"
        canary_code = witness_code = 7
        assert (await provider.verify_egress())["state"] == "inconclusive"
        assert not probe_names
        with pytest.raises(ValueError, match="prefix"):
            await provider.destroy("another-team")
        await provider.destroy(name)
        await provider.destroy(name)
        assert await provider.get(name) is None
    finally:
        server.should_exit = True
        await asyncio.wait_for(worker, 5)
        listener.close()


async def test_sprites_public_helpers_match_original(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
    if not fixture:
        pytest.skip("Pinned Sprites SDK fixture is unavailable")
    env = {"ORDER": "L'adresses\r\n", "LANG": "en_US"}
    statuses = [None, "RUNNING", "warm", "cold", "other"]
    projects = ["My App", "__A/Long__Project__", "a" * 83]
    result = await run_original_provider(
        "bonds/code-sandbox/flyio-sprites",
        """
        console.log(JSON.stringify({
          path: provider.SPRITES_ACCESS_SHIM_PATH, shim: provider.SPRITES_ACCESS_SHIM_SOURCE,
          env: provider.renderPlatformEnv(data.env), statuses: data.statuses.map(provider.mapSpriteStatus),
          names: data.projects.map(project => provider.spriteNameFor('mol-', project)),
        }));
        """,
        {"env": env, "statuses": statuses, "projects": projects},
        fixtures=(fixture,),
    )
    assert result == {
        "path": SPRITES_ACCESS_SHIM_PATH,
        "shim": SPRITES_ACCESS_SHIM_SOURCE,
        "env": render_platform_env(env),
        "statuses": [map_sprite_status(item) for item in statuses],
        "names": [sprite_name_for("mol-", value) for value in projects],
    }


def test_sprites_preload_preserves_regular_permission_errors(tmp_path):
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to test the Sprites preload")
    preload = tmp_path / "preload.cjs"
    preload.write_text(SPRITES_ACCESS_SHIM_SOURCE)
    subprocess.run(
        [
            node,
            "--input-type=commonjs",
            "-e",
            """
            const assert = require('node:assert/strict');
            const fs = require('node:fs');
            const { promisify } = require('node:util');
            const file = process.argv[1];
            const denied = Object.assign(new Error('fixture denial'), {code: 'EACCES'});
            const syncAccess = fs.accessSync;
            const asyncAccess = fs.access;
            const promiseAccess = fs.promises.access;
            const exists = fs.existsSync;
            fs.accessSync = (path, mode) => {
              if (path === file) throw denied;
              return syncAccess(path, mode);
            };
            fs.access = (path, mode, callback) =>
              path === file ? callback(denied) : asyncAccess(path, mode, callback);
            fs.promises.access = async (path, mode) => {
              if (path === file) throw denied;
              return promiseAccess(path, mode);
            };
            fs.existsSync = (path) => path === file ? false : exists(path);
            require(file);
            const check = promisify(fs.access);
            (async () => {
              assert.equal(fs.existsSync(file), true);
              assert.equal(fs.existsSync(file + '.missing'), false);
              fs.accessSync(file, fs.constants.F_OK);
              await check(file);
              await fs.promises.access(file);
              for (const mode of [fs.constants.R_OK, fs.constants.W_OK, fs.constants.X_OK]) {
                assert.throws(() => fs.accessSync(file, mode), {code: 'EACCES'});
                await assert.rejects(check(file, mode), {code: 'EACCES'});
                await assert.rejects(fs.promises.access(file, mode), {code: 'EACCES'});
              }
            })().catch(error => { console.error(error); process.exitCode = 1; });
            """,
            str(preload),
        ],
        capture_output=True,
        check=True,
        timeout=5,
        env={"PATH": os.defpath},
    )
