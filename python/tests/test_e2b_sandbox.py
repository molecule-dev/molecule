"""Exercise the official E2B SDK against a local control plane fixture."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from types import SimpleNamespace
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.e2b_sandbox import E2BSandboxProvider
from molecule_api.code_sandbox import CodeSandbox, Sandbox


@pytest.fixture
def control_plane():
    key = uuid4().hex
    calls = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (self.command, self.path, self.headers.get("X-API-Key") == key, body)
            )
            self.send_response(201)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {
                        "templateID": "local-template",
                        "sandboxID": "fixture-sandbox",
                        "clientID": "fixture-client",
                        "envdVersion": "0.5.3",
                        "domain": "preview.example.test",
                    }
                ).encode()
            )

        def do_DELETE(self):
            calls.append(
                (self.command, self.path, self.headers.get("X-API-Key") == key, {})
            )
            self.send_response(204)
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            thread.join(timeout=2)


async def test_native_e2b_sdk_create_and_delete_wire(control_plane):
    sdk = pytest.importorskip("e2b")
    base, key, calls = control_plane
    adapter = E2BSandboxProvider(
        api_key=key,
        api_url=base,
        default_timeout_ms=21_250,
        default_allow_out=["example.test"],
    )
    registry = CodeSandbox(BondRegistry())
    registry.set_provider(adapter)
    assert registry.require_provider() is adapter
    assert adapter.hosting_capabilities == {"longLived": False, "routable": False}
    sandbox = await adapter.create(
        {
            "projectId": "project",
            "templateId": "local-template",
            "labels": {"userId": "fixture"},
            "volumeName": "vol_fixture",
            "volumeMountPath": "/data/project",
        }
    )
    assert isinstance(sandbox, Sandbox) and sandbox.status == "running"
    assert (
        sandbox.get_preview_url(8080)
        == "https://8080-fixture-sandbox.preview.example.test"
    )
    await adapter.destroy(sandbox.id)
    method, path, authenticated, payload = calls[0]
    assert (method, path, authenticated) == ("POST", "/v2/sandboxes", True)
    assert payload["templateID"] == "local-template" and payload["timeout"] == 22
    assert payload["network"]["allowOut"] == ["example.test"]
    assert payload["network"]["denyOut"] == [sdk.ALL_TRAFFIC]
    assert payload["autoPause"] and payload["autoPauseMemory"]
    assert payload["autoResume"] == {"enabled": False}
    assert payload["volumeMounts"]
    assert calls[1][:3] == ("DELETE", "/sandboxes/fixture-sandbox", True)


async def test_e2b_files_commands_hibernation_and_passive_listing():
    pytest.importorskip("e2b")
    from e2b.sandbox_async.commands.command_handle import CommandExitException

    stored = {}
    events = []

    class Files:
        async def read(self, path, **_):
            return stored[path]

        async def write(self, path, content):
            stored[path] = content

        async def remove(self, path):
            stored.pop(path)

        async def list(self, _path, **_):
            return [SimpleNamespace(name="file", type="file", size=3)]

    class Handle:
        sandbox_id = "runtime"
        files = Files()

        @property
        def commands(self):
            return self

        @staticmethod
        def get_host(port):
            return f"{port}-runtime.example.test"

        async def run(self, command, **options):
            assert options["background"] is True
            events.append(("command", command, options["timeout"]))
            return self

        async def wait(self):
            raise CommandExitException(
                stderr="details", stdout="output", exit_code=7, error=None
            )

        async def pause(self, **options):
            events.append(("pause", options["mode"], options["strict"]))
            return True

    class Page:
        has_next = True

        async def next_items(self):
            self.has_next = False
            return [
                SimpleNamespace(
                    sandbox_id="runtime", state="running", metadata={"userId": "owner"}
                ),
                SimpleNamespace(
                    sandbox_id="sleeping", state="paused", metadata={"userId": "owner"}
                ),
                SimpleNamespace(
                    sandbox_id="other", state="running", metadata={"userId": "someone"}
                ),
            ]

    class Client:
        async def create(self, *_args, **_options):
            return Handle()

        async def connect(self, identifier, **options):
            events.append(("connect", identifier, options.get("timeout")))
            return Handle()

        def list(self, **_):
            return Page()

    adapter = E2BSandboxProvider(client=Client())
    with pytest.raises(ValueError, match="mount"):
        await adapter.create({"projectId": "test", "volumeName": "volume"})
    sandbox = await adapter.create({"projectId": "test"})
    await sandbox.write_file("/workspace/readme", "fixture")
    await sandbox.write_file_bytes("/workspace/blob", b"\x00\x01\xff")
    assert await sandbox.read_file("/workspace/readme") == "fixture"
    assert await sandbox.read_file_bytes("/workspace/blob") == b"\x00\x01\xff"
    assert await sandbox.read_dir("/workspace") == [
        {"name": "file", "type": "file", "size": 3}
    ]
    await sandbox.delete_file("/workspace/blob")
    assert await sandbox.exec("echo fixture", {"timeout": 2100}) == {
        "stdout": "output",
        "stderr": "details",
        "exitCode": 7,
    }
    assert (await sandbox.hibernate())["processesPreserved"]
    assert sandbox.status == "sleeping"
    await sandbox.wake()
    assert sandbox.status == "running"
    assert [handle.id for handle in await adapter.list("owner")] == ["runtime"]
    assert events == [
        ("command", "echo fixture", 2.1),
        ("pause", "full", True),
        ("connect", "runtime", 3600),
        ("connect", "runtime", None),
    ]
