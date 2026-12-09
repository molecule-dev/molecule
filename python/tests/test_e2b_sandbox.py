"""Exercise the official E2B SDK against a local control plane fixture."""

import asyncio
import io
import json
import re
import tarfile
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import time
from types import SimpleNamespace
from urllib.parse import urlencode
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.e2b_sandbox import NON_PUBLIC_IPV4_CIDRS, E2BSandboxProvider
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

        def do_PUT(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (self.command, self.path, self.headers.get("X-API-Key") == key, body)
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
    await sandbox.apply_network(["api.example.test"])
    await sandbox.apply_network([], public_only=True)
    await adapter.destroy(sandbox.id)
    method, path, authenticated, payload = calls[0]
    assert (method, path, authenticated) == ("POST", "/v2/sandboxes", True)
    assert payload["templateID"] == "local-template" and payload["timeout"] == 22
    assert payload["network"]["allowOut"] == ["example.test"]
    assert payload["network"]["denyOut"] == [sdk.ALL_TRAFFIC]
    assert payload["autoPause"] and payload["autoPauseMemory"]
    assert payload["autoResume"] == {"enabled": False}
    assert payload["volumeMounts"]
    assert calls[1] == (
        "PUT",
        "/sandboxes/fixture-sandbox/network",
        True,
        {"allowOut": ["api.example.test"], "denyOut": [sdk.ALL_TRAFFIC]},
    )
    assert calls[2] == (
        "PUT",
        "/sandboxes/fixture-sandbox/network",
        True,
        {"denyOut": list(NON_PUBLIC_IPV4_CIDRS)},
    )
    assert calls[3][:3] == ("DELETE", "/sandboxes/fixture-sandbox", True)
    ephemeral = await adapter.create_ephemeral({"projectId": "fixture-run"}, 12_500)
    assert calls[4][3]["timeout"] == 13
    assert not calls[4][3].get("autoPause", False)
    await adapter.destroy(ephemeral.id)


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


async def test_e2b_passive_reads_snapshot_serialization_and_paused_volume_protection():
    pytest.importorskip("e2b")
    calls = []
    created = asyncio.Event()
    complete = asyncio.Event()
    started = datetime(2026, 11, 12, 10, 12, tzinfo=UTC)
    row = SimpleNamespace(
        name="from-golden",
        sandbox_id="fixture",
        template_id="snap-persisted",
        started_at=started,
        state="running",
        metadata={"projectId": "project"},
        lifecycle={"auto_resume": False},
        volume_mounts=[{"name": "persistent", "path": "/data"}],
    )
    snapshot = SimpleNamespace(
        snapshot_id="snap-persisted", names=["fixture/from-golden"]
    )

    class Page:
        has_next = True

        def __init__(self, items):
            self._items = items

        async def next_items(self):
            self.has_next = False
            return self._items

    class Files:
        async def read(self, path, *, format, request_timeout):
            assert (
                path == "/workspace/readme"
                and format == "bytes"
                and request_timeout == 10
            )
            calls.append("read")
            return b"fixture"

    class Client:
        async def create(self, *_args, **_options):
            return SimpleNamespace(sandbox_id=row.sandbox_id, files=Files())

        async def get_info(self, sandbox_id, **_):
            assert sandbox_id == row.sandbox_id
            calls.append("describe")
            return row

        def list(self, **_):
            return Page([row])

        async def create_snapshot(self, sandbox_id, name, *, mode):
            assert (
                sandbox_id == row.sandbox_id
                and name == "from-golden"
                and mode == "full"
            )
            calls.append("snapshot")
            created.set()
            await complete.wait()
            return snapshot

        def list_snapshots(self, *, name):
            return Page([snapshot] if name in (None, "from-golden") else [])

        async def delete_snapshot(self, snapshot_id):
            calls.append(("delete", snapshot_id))

    class Volumes:
        async def list(self):
            return [SimpleNamespace(name="persistent", volume_id="volume-fixture")]

    provider = E2BSandboxProvider(client=Client(), volume_client=Volumes())
    sandbox = await provider.create({"projectId": "project"})
    descriptor = await provider.describe(sandbox.id)
    assert descriptor["createdAt"] == "2026-11-12T10:12:00.000Z"
    assert descriptor["volumeName"] == "persistent"
    passive = await provider.read_only(sandbox.id)
    assert passive and not hasattr(passive, "exec")
    assert await passive.read_file_bytes("/workspace/readme") == b"fixture"
    row.lifecycle["auto_resume"] = True
    assert await provider.read_only(sandbox.id) is None
    row.lifecycle["auto_resume"] = False
    with pytest.raises(ValueError, match="mounted volumes"):
        await provider.commit_template(
            {
                "sandboxId": sandbox.id,
                "templateId": "from-golden",
                "capturePaths": ["/data/files"],
            }
        )
    async with asyncio.TaskGroup() as tasks:
        capture = tasks.create_task(
            provider.commit_template(
                {"sandboxId": sandbox.id, "templateId": "from-golden"}
            )
        )
        await asyncio.wait_for(created.wait(), 1)
        concurrent_read = tasks.create_task(provider.describe(sandbox.id))
        await asyncio.sleep(0)
        assert not concurrent_read.done()
        complete.set()
    assert capture.result()["ref"] == "snap-persisted"
    assert concurrent_read.result()["status"] == "running"
    row.state = "paused"
    assert await provider.read_only(sandbox.id) is None
    assert (await provider.describe(sandbox.id))["status"] == "sleeping"
    assert (await provider.list_volumes({"namePrefix": "per", "attached": True}))[0][
        "name"
    ] == "persistent"
    with pytest.raises(RuntimeError, match="uses this volume"):
        await provider.remove_volume("persistent")
    assert (await provider.get_template("from-golden"))["inUse"]
    with pytest.raises(RuntimeError, match="uses this template"):
        await provider.remove_template("from-golden")
    row.name = row.template_id = "different"
    await provider.remove_template("from-golden")
    assert calls[-1] == ("delete", "snap-persisted")


async def test_e2b_command_and_terminal_input_output_resize_and_kill():
    pytest.importorskip("e2b")
    events = []

    class Command:
        pid = 142

        def __init__(self):
            self.closed = asyncio.Event()

        async def wait(self):
            await self.closed.wait()

        async def send_stdin(self, data):
            events.append(("command-input", data))

        async def kill(self):
            events.append(("kill", self.pid))
            self.closed.set()

    class Commands:
        async def run(self, cmd, **opts):
            assert cmd == "printf fixture" and opts["stdin"] and opts["background"]
            assert not opts["retain_output"]
            opts["on_stdout"]("fixture")
            opts["on_stderr"]("details")
            return Command()

    class Terminal:
        async def create(self, size, *, on_data, cwd, envs, timeout):
            assert (size.rows, size.cols) == (24, 80)
            assert cwd == "/workspace" and timeout == 3600
            assert envs == {"MOL_CODE_SANDBOX_PTY_COMMAND": "printf fixture"}
            stdout = "✓".encode()
            on_data(stdout[:1])
            on_data(stdout[1:])
            return Command()

        async def send_stdin(self, pid, data):
            events.append(("terminal-input", pid, data))

        async def resize(self, pid, size):
            events.append(("resize", pid, size.rows, size.cols))

    class Client:
        async def create(self, *_args, **_options):
            return SimpleNamespace(
                sandbox_id="fixture", commands=Commands(), pty=Terminal()
            )

    sandbox = await E2BSandboxProvider(client=Client()).create({"projectId": "project"})
    command = await sandbox.spawn("printf fixture")
    stdout, stderr = [], []
    command.on_stdout(stdout.append)
    command.on_stderr(stderr.append)
    assert stdout == ["fixture"] and stderr == ["details"]
    command.write("stdin")
    closed = asyncio.Event()
    command.on_close(closed.set)
    command.kill()
    await asyncio.wait_for(closed.wait(), 1)
    assert events == [("command-input", b"stdin"), ("kill", 142)]
    terminal = await sandbox.spawn(
        "printf fixture", {"cwd": "/workspace", "pty": {"cols": 80, "rows": 24}}
    )
    terminal.on_stdout(stdout.append)
    assert stdout[-1] == "✓"
    assert b"MOL_CODE_SANDBOX_PTY_COMMAND" in events[-1][-1]
    terminal.write("fixture")
    terminal.resize({"cols": 120, "rows": 35})
    closed.clear()
    terminal.on_close(closed.set)
    terminal.kill()
    await asyncio.wait_for(closed.wait(), 1)
    assert events[-3:] == [
        ("terminal-input", 142, b"fixture"),
        ("resize", 142, 35, 120),
        ("kill", 142),
    ]


async def test_e2b_rooted_archives_signed_lease_and_cleanup(tmp_path):
    pytest.importorskip("e2b")
    auth = uuid4().hex
    archive_commands = []
    removed = []
    source = tmp_path / "source files"
    source.mkdir()
    (source / "sample.txt").write_text("fixture data\n")

    class Files:
        async def write(self, name, data, *, request_timeout):
            assert name.startswith("/tmp/mol-import-")
            assert request_timeout == 300
            Path(name).write_bytes(data.read())

        async def read(self, name, *, format, request_timeout):
            assert name.startswith("/tmp/mol-export-")
            assert format == "stream" and request_timeout == 300

            async def stream():
                yield Path(name).read_bytes()

            return stream()

        async def remove(self, name):
            assert name.startswith(("/tmp/mol-import-", "/tmp/mol-export-"))
            Path(name).unlink(missing_ok=True)
            removed.append(name)

    class Handle:
        sandbox_id = "fixture"
        files = Files()

        @property
        def commands(self):
            return self

        async def run(self, script, **opts):
            assert auth not in script and opts["background"]
            archive_commands.append(script)
            child = await asyncio.create_subprocess_exec(
                "sh",
                "-c",
                script,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(child.communicate(), 3)

            async def wait():
                return SimpleNamespace(
                    stdout=stdout.decode(),
                    stderr=stderr.decode(),
                    exit_code=child.returncode,
                )

            return SimpleNamespace(wait=wait)

        def download_url(self, path, *, use_signature_expiration):
            assert Path(path).is_file() and use_signature_expiration > 0
            return "https://sandbox.example.test/files?" + urlencode(
                {
                    "path": path,
                    "signature": auth,
                    "signature_expiration": int(time()) + use_signature_expiration,
                }
            )

    class Client:
        async def create(self, *_args, **_options):
            return Handle()

    sandbox = await E2BSandboxProvider(client=Client()).create({"projectId": "fixture"})
    output = await sandbox.export_files(str(source))
    archive = b"".join([chunk async for chunk in output])
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as captured:
        assert (
            captured.extractfile("source files/sample.txt").read() == b"fixture data\n"
        )
    assert len(removed) == 1

    async def archived():
        yield archive

    destination = tmp_path / "restored"
    await sandbox.import_files(str(destination), archived())
    assert (destination / "source files" / "sample.txt").read_text() == "fixture data\n"
    assert len(removed) == 2
    with pytest.raises(RuntimeError, match="archive preparation"):
        await sandbox.export_archive(str(source), {"maxBytes": 1, "timeoutMs": 30_000})
    assert len(removed) == 3
    lease = await sandbox.export_archive(
        str(source), {"maxBytes": 40_000, "timeoutMs": 30_000}
    )
    assert 0 < lease.expires_at - time() * 1000 <= 30_000
    assert auth not in repr(lease)
    paths = re.findall(r"/tmp/mol-export-[a-f0-9]+\.tar\.gz", archive_commands[-1])
    assert paths and Path(paths[0]).is_file()
    await asyncio.gather(lease.dispose(), lease.dispose())
    assert not Path(paths[0]).exists() and len(removed) == 4


async def test_e2b_restores_a_scoped_passive_read_on_another_instance(monkeypatch):
    sdk = pytest.importorskip("e2b")
    cred = uuid4().hex
    persisted = {}
    events = []

    class Store:
        async def get(self, sandbox_id):
            return persisted.get(sandbox_id)

        async def set(self, sandbox_id, serialized):
            persisted[sandbox_id] = serialized

    class Files:
        async def read(self, name, *, format, request_timeout):
            assert (
                name == "/workspace/readme"
                and format == "bytes"
                and request_timeout == 10
            )
            events.append("read")
            return b"workspace file"

    class Client:
        async def create(self, *_args, **_options):
            return SimpleNamespace(
                sandbox_id="fixture", _envd_access_token=cred, files=Files()
            )

        async def get_info(self, identifier, **_):
            events.append("describe")
            return SimpleNamespace(
                sandbox_id=identifier,
                sandbox_domain="sandbox.example.test",
                envd_version="0.6.2",
                state="running",
                lifecycle={"auto_resume": False},
            )

    def restore(**kwargs):
        assert kwargs["sandbox_id"] == "fixture"
        assert kwargs["sandbox_domain"] == "sandbox.example.test"
        assert kwargs["envd_access_token"] == cred
        headers = kwargs["connection_config"].sandbox_headers
        assert (
            headers["E2b-Sandbox-Id"] == "fixture" and headers["X-Access-Token"] == cred
        )
        assert "X-API-Key" not in headers
        events.append("restore")
        return SimpleNamespace(files=Files())

    monkeypatch.setattr(sdk, "AsyncSandbox", restore)
    store = Store()
    first = E2BSandboxProvider(client=Client(), read_handle_store=store)
    sandbox = await first.create({"projectId": "fixture"})
    second = E2BSandboxProvider(client=Client(), read_handle_store=store)
    reader = await second.read_only(sandbox.id)
    assert await reader.read_file_bytes("/workspace/readme") == b"workspace file"
    assert events == ["describe", "restore", "describe", "restore", "read"]
    persisted[sandbox.id] = json.dumps({"id": "different", "accessToken": cred})
    with pytest.raises(RuntimeError, match="Invalid passive E2B"):
        await second.read_only(sandbox.id)


@pytest.mark.parametrize(
    ("codes", "policy_applied", "expected"),
    [
        (("204", "000", "000"), True, "filtered"),
        (("204", "000", "204"), True, "open"),
        (("000", "000", "000"), True, "inconclusive"),
        (("204", "000", "000"), False, "inconclusive"),
        (("204", "204", "000"), False, "open"),
    ],
)
async def test_e2b_egress_witnesses_and_probe_retirement(
    codes, policy_applied, expected
):
    pytest.importorskip("e2b")
    called = []
    targets = dict(
        zip(("registry.npmjs.org", "example.com", "1.1.1.1"), codes, strict=True)
    )

    class Handle:
        sandbox_id = "probe-fixture"

        @property
        def commands(self):
            return self

        async def update_network(self, policy):
            assert policy["allow_out"] == ["registry.npmjs.org", "*.npmjs.org"]
            if not policy_applied:
                raise RuntimeError("fixture policy was not applied")
            called.append("updated")

        async def run(self, command, **opts):
            host = command.rsplit("https://", 1)[1].rstrip("/")
            assert opts["timeout"] == 12 and host in targets

            async def wait():
                return SimpleNamespace(stdout=targets[host], stderr="", exit_code=0)

            return SimpleNamespace(wait=wait)

    class Client:
        async def create(self, _template, **options):
            assert options["metadata"]["projectId"].startswith("egress-probe-")
            assert options["timeout"] <= 90
            assert options["lifecycle"] == {
                "on_timeout": {"action": "kill"},
                "auto_resume": False,
            }
            return Handle()

        async def kill(self, sandbox_id, **_):
            assert sandbox_id == "probe-fixture"
            called.append("destroyed")

    provider = E2BSandboxProvider(client=Client())
    assert (await provider.verify_egress())["state"] == expected
    assert called[-1] == "destroyed"
