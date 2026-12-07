"""Run the Fly Machines wire contract against an authenticated loopback API."""

import base64
import json
import shlex
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.fly_machines_sandbox import (
    FlyMachinesError,
    FlyMachinesSandboxProvider,
)
from molecule_api.code_sandbox import CodeSandbox, Sandbox

MACHINE = "1234abcd1234ef"
OTHER = "abcdef12345678"
ROOT = "/v1/apps/molecule-fixture/machines"


@pytest.fixture
def fly_api():
    token = uuid4().hex
    machine = {"id": MACHINE, "state": "starting"}
    other = {"id": OTHER, "state": "started", "config": {"metadata": {}}}
    calls = []
    uploaded = []
    failures = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def response(self, status, payload=None):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if payload is not None:
                self.wfile.write(json.dumps(payload).encode())

        def dispatch(self):
            if self.headers.get("Authorization") != f"Bearer {token}":
                self.response(401)
                return
            request = urlsplit(self.path)
            query = parse_qs(request.query)
            content = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            body = json.loads(content) if content else None
            route = request.path.removeprefix(ROOT)
            calls.append((self.command, route, query, body))
            if route in failures:
                self.response(failures[route], {"message": "fixture upstream error"})
                return
            if not route and self.command == "POST":
                machine["config"] = body["config"]
                self.response(201, machine)
            elif not route:
                self.response(200, [machine, other])
            elif route == f"/{OTHER}" and self.command == "GET":
                self.response(200, other)
            elif route == f"/{MACHINE}/wait":
                machine["state"] = query["state"][0]
                self.response(200)
            elif route == f"/{MACHINE}/exec":
                result = {"exit_code": 0, "stdout": "", "stderr": ""}
                program = body["command"][-1]
                if program.startswith("base64 -- "):
                    result["stdout"] = base64.b64encode(b"file\x00payload").decode()
                elif program.startswith("printf %s "):
                    uploaded.append(base64.b64decode(shlex.split(program)[2]))
                elif program.startswith("find "):
                    result["stdout"] = "d\0nested\0f\0test\nfile\0"
                elif program.startswith("cd -- "):
                    result.update(
                        {"exit_code": 7, "stdout": "output", "stderr": "error"}
                    )
                self.response(200, result)
            elif route == f"/{MACHINE}" and self.command == "DELETE":
                machine["state"] = "destroyed"
                self.response(204)
            elif route == f"/{MACHINE}":
                self.response(200, machine)
            elif route.startswith(f"/{MACHINE}/") and self.command == "POST":
                self.response(200)
            else:
                self.response(404)

        do_GET = dispatch
        do_POST = dispatch
        do_DELETE = dispatch

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            provider = FlyMachinesSandboxProvider(
                app="molecule-fixture",
                token=token,
                base_url=f"http://127.0.0.1:{server.server_port}/v1",
            )
            yield provider, calls, uploaded, failures
        finally:
            server.shutdown()
            thread.join(timeout=2)


async def test_fly_machines_lifecycle_and_files(fly_api):
    provider, calls, uploaded, failures = fly_api
    bonds = CodeSandbox(BondRegistry())
    bonds.set_provider(provider)
    sandbox = await provider.create(
        {
            "projectId": "test-project",
            "region": "ams",
            "env": {"LANG": "en"},
            "command": ["printf", "fixture"],
            "idleAction": "suspend",
            "labels": {"molecule-sandbox.managed": "false", "group": "tests"},
            "resources": {"cpu": 2, "memoryMB": 2048, "diskMB": 512},
        }
    )
    assert isinstance(sandbox, Sandbox)
    assert sandbox.status == "running"
    assert sandbox.id == f"molecule-fixture:{MACHINE}"
    assert sandbox.preview_url == "https://molecule-fixture.fly.dev"
    create = calls[0][3]
    assert create["region"] == "ams"
    config = create["config"]
    assert config["guest"] == {"cpus": 2, "cpu_kind": "shared", "memory_mb": 2048}
    assert config["init"] == {"exec": ["printf", "fixture"]}
    assert config["metadata"]["molecule-sandbox.managed"] == "true"
    assert config["metadata"]["molecule-sandbox.projectId"] == "test-project"
    assert config["metadata"]["molecule-sandbox.createAttempt"] == create["name"]
    assert config["services"][0]["autostop"] == "suspend"
    assert [row.id for row in await provider.list("all")] == [sandbox.id]
    assert await provider.get(f"molecule-fixture:{OTHER}") is None
    assert await provider.get(f"another-app:{MACHINE}") is None
    await provider.destroy(f"molecule-fixture:{OTHER}")
    assert all(call[0] != "DELETE" for call in calls)
    failures[f"/{MACHINE}"] = 503
    with pytest.raises(FlyMachinesError, match="503"):
        await provider.get(sandbox.id)
    failures.clear()
    assert (await provider.get(sandbox.id)).status == "running"
    await sandbox.sleep()
    assert sandbox.status == "sleeping"
    await sandbox.wake()
    assert sandbox.status == "running"
    await sandbox.stop()
    assert sandbox.status == "stopped"
    await sandbox.start()
    assert sandbox.status == "running"
    assert await sandbox.exec(
        "printf fixture", {"cwd": "/tmp path", "env": {"TZ": "UTC +2"}, "timeout": 1250}
    ) == {
        "exitCode": 7,
        "stdout": "output",
        "stderr": "error",
    }
    exec_calls = [call[3] for call in calls if call[1] == f"/{MACHINE}/exec"]
    assert exec_calls[-1] == {
        "command": [
            "/bin/sh",
            "-c",
            "cd -- '/tmp path' && env 'TZ=UTC +2' /bin/sh -c 'printf fixture'",
        ],
        "timeout": 2,
    }
    assert await sandbox.read_file_bytes("/data/some file") == b"file\x00payload"
    binary = bytes(range(256)) * 80
    await sandbox.write_file_bytes("/data/destination", binary)
    assert len(uploaded) == 3
    assert b"".join(uploaded) == binary
    assert await sandbox.read_dir("/data") == [
        {"name": "nested", "type": "directory"},
        {"name": "test\nfile", "type": "file"},
    ]
    await sandbox.delete_file("/data/destination")
    with pytest.raises(ValueError, match="size limit"):
        await sandbox.exec("a" * 15_001)
    await provider.destroy(sandbox.id)
    assert ("DELETE", f"/{MACHINE}", {"force": ["true"]}, None) in calls
    assert await provider.get(sandbox.id) is None
    assert await provider.list("all") == []


async def test_fly_machines_wait_failure_cleans_up_owned_machine(fly_api):
    provider, calls, _, failures = fly_api
    failures[f"/{MACHINE}/wait"] = 503
    with pytest.raises(FlyMachinesError, match="503"):
        await provider.create({"projectId": "sample"})
    assert ("DELETE", f"/{MACHINE}", {"force": ["true"]}, None) in calls
