"""Run the Fly Machines wire contract against an authenticated loopback API."""

import asyncio
import base64
import json
import os
import shlex
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
from xml.etree import ElementTree

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.fly_machines_native import FlyMachinesNativeProvider
from molecule_api.bonds.fly_machines_sandbox import (
    FlyMachinesError,
    FlyMachinesSandboxProvider,
)
from molecule_api.code_sandbox import CodeSandbox, Sandbox
from molecule_api.native_node import NativeNodeError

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
            if route == "/v1/apps/molecule-fixture" and self.command == "GET":
                self.response(200, {"name": "molecule-fixture"})
            elif not route and self.command == "POST":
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
            elif route == f"/{MACHINE}" and self.command == "POST":
                machine["config"] = body["config"]
                self.response(200, machine)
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


async def test_native_fly_machine_worker_routes_lifecycle(fly_api, monkeypatch):
    packages = os.getenv("MOLECULE_TEST_FLY_NODE_PACKAGES")
    if not packages:
        pytest.skip("Pinned Fly Machines Node SDK fixture is unavailable")
    direct, calls, _, _ = fly_api
    monkeypatch.setenv("FLY_API_MIN_REQUEST_GAP_MS", "0")
    monkeypatch.setenv("NODE_ENV", "test")
    provider = FlyMachinesNativeProvider(
        node_packages=packages,
        config={
            "apiUrl": direct._base,
            "apiToken": direct._token,
            "appPerProject": False,
            "appName": "molecule-fixture",
            "previewUrlTemplate": "https://{app}.example.test/{machineId}/{port}",
            "requestTimeoutMs": 2000,
        },
    )
    try:
        registry = CodeSandbox(BondRegistry())
        registry.set_provider(provider)
        sandbox = await registry.require_provider().create(
            {
                "projectId": "test-project",
                "region": "ams",
                "env": {"LANG": "en"},
                "labels": {"purpose": "contract"},
                "idleAction": "suspend",
            }
        )
        assert sandbox.id == f"molecule-fixture:{MACHINE}"
        assert sandbox.status == "running"
        assert (
            sandbox.get_preview_url(4000)
            == f"https://molecule-fixture.example.test/{MACHINE}/4000"
        )
        assert [row.id for row in await provider.list("fixture")] == [sandbox.id]
        rows = await provider.find(
            {"projectId": "test-project", "labels": {"purpose": "contract"}}
        )
        assert [row["id"] for row in rows] == [sandbox.id]
        await sandbox.sleep()
        assert sandbox.status == "sleeping"
        await sandbox.wake()
        assert sandbox.status == "running"
        await sandbox.set_idle_action("off")
        await provider.activate(
            sandbox.id, {"command": ["printf", "fixture"], "idleAction": "off"}
        )
        update = next(
            body
            for method, path, _, body in reversed(calls)
            if method == "POST" and path == f"/{MACHINE}"
        )
        assert update["config"]["init"] == {"exec": ["printf", "fixture"]}
        assert update["config"]["services"][0]["autostop"] == "off"
        with pytest.raises(ValueError, match="lifecycle lock"):
            await provider.destroy(sandbox.id)
        lock = asyncio.Event()
        lock.set()
        with pytest.raises(asyncio.CancelledError):
            await provider.destroy(sandbox.id, lock)
        assert not any(method == "DELETE" for method, *unused in calls)
        await provider.destroy(sandbox.id, asyncio.Event())
        assert await provider.get(sandbox.id) is None
    finally:
        await provider.close()


@pytest.fixture
def fly_template_bucket():
    objects = {}
    operations = []

    class Bucket(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def dispatch(self):
            if not self.headers.get("Authorization", "").startswith(
                "AWS4-HMAC-SHA256 "
            ):
                self.send_error(403)
                return
            request = urlsplit(self.path)
            query = parse_qs(request.query, keep_blank_values=True)
            key = request.path.removeprefix("/fixture-bucket").lstrip("/")
            operations.append((self.command, key))
            response, content_type = b"", "application/octet-stream"
            if self.command == "HEAD":
                if key not in objects:
                    self.send_error(404)
                    return
                response = objects[key]
            elif self.command == "GET" and "list-type" in query:
                root = ElementTree.Element("ListBucketResult")
                ElementTree.SubElement(root, "IsTruncated").text = "false"
                prefix = query.get("prefix", [""])[0]
                for name, data in objects.copy().items():
                    if name.startswith(prefix):
                        entry = ElementTree.SubElement(root, "Contents")
                        ElementTree.SubElement(entry, "Key").text = name
                        ElementTree.SubElement(entry, "Size").text = str(len(data))
                        ElementTree.SubElement(
                            entry, "LastModified"
                        ).text = datetime.now(UTC).isoformat()
                response, content_type = ElementTree.tostring(root), "application/xml"
            elif self.command == "GET":
                if key not in objects:
                    self.send_error(404)
                    return
                response = objects[key]
            elif self.command == "PUT":
                objects[key] = self.rfile.read(int(self.headers["Content-Length"]))
            elif self.command == "POST" and "delete" in query:
                body = self.rfile.read(int(self.headers["Content-Length"]))
                for element in ElementTree.fromstring(body).iter():
                    if element.tag.rsplit("}", 1)[-1] == "Key":
                        objects.pop(element.text, None)
                response, content_type = b"<DeleteResult/>", "application/xml"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(response)

        do_GET = do_HEAD = do_PUT = do_POST = dispatch

    with ThreadingHTTPServer(("127.0.0.1", 0), Bucket) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", objects, operations
        finally:
            server.shutdown()
            thread.join(timeout=2)


async def test_native_fly_machine_journal_and_template_store(
    fly_api, fly_template_bucket, monkeypatch
):
    packages = os.getenv("MOLECULE_TEST_FLY_NODE_PACKAGES")
    if not packages:
        pytest.skip("Pinned Fly Machines Node SDK fixture is unavailable")
    direct, calls, _, _ = fly_api
    storage_endpoint, objects, storage_calls = fly_template_bucket
    monkeypatch.setenv("FLY_API_MIN_REQUEST_GAP_MS", "0")
    monkeypatch.setenv("NODE_ENV", "test")
    events = []

    class Journal:
        def __getattr__(self, name):
            if name == "with_lock":
                raise AttributeError(name)

            async def capture(*args):
                events.append((name, args))
                if name in {"for_app", "reclaimable"}:
                    return []
                return None

            return capture

    provider = FlyMachinesNativeProvider(
        node_packages=packages,
        journal=Journal(),
        config={
            "apiUrl": direct._base,
            "apiToken": direct._token,
            "appPerProject": False,
            "appName": "molecule-fixture",
            "templateBucket": "fixture-bucket",
            "templatePrefix": "fixture-templates",
            "templateEndpoint": storage_endpoint,
            "templateRegion": "us-east-1",
            "templateAccessKeyId": uuid4().hex,
            "templateSecretAccessKey": uuid4().hex,
            "templateForcePathStyle": True,
            "templateTransferTimeoutMs": 30_000,
            "requestTimeoutMs": 2000,
        },
    )
    try:
        sandbox = await provider.create({"projectId": "fixture"})
        assert events[0][0] == "assert_create_allowed"
        assert events[1][0] == "begin" and events[1][1][0]["projectId"] == "fixture"
        assert events[-1][0] == "mark_state" and events[-1][1][1:] == (
            "serving",
            sandbox.id,
        )
        assert any(
            name == "record_machine_provenance" and args[-1] == MACHINE
            for name, args in events
        )
        assert await provider.get_template("golden") is None
        archive_key = "fixture-templates/golden/archive.tar.gz"
        # The fixture Machine accepts the capture exec and represents its uploaded object.
        objects[archive_key] = b"fixture archive"
        template = await provider.commit_template(
            {
                "sandboxId": sandbox.id,
                "templateId": "golden",
                "capturePaths": ["/workspace/app"],
                "label": "fixture",
            }
        )
        assert (
            template["ref"] == "s3://fixture-bucket/" + archive_key
            and template["label"] == "fixture"
        )
        assert (
            template["sizeBytes"] == len(objects[archive_key]) and not template["inUse"]
        )
        assert ("HEAD", archive_key) in storage_calls
        assert [
            row["id"] for row in await provider.list_templates({"idPrefix": "gol"})
        ] == ["golden"]
        assert any(
            method == "POST" and path == f"/{MACHINE}/exec"
            for method, path, _, _ in calls
        )
        lease_key = "fixture-templates/golden/leases/live"
        objects[lease_key] = b"live fixture lease"
        assert (await provider.get_template("golden"))["inUse"]
        with pytest.raises(NativeNodeError):
            await provider.remove_template("golden")
        assert archive_key in objects
        del objects[lease_key]
        await provider.remove_template("golden")
        assert await provider.get_template("golden") is None
    finally:
        await provider.close()
