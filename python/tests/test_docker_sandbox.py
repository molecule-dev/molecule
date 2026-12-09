"""Optional live Docker sandbox lifecycle without touching unrelated containers."""

import asyncio
import io
import os
import tarfile
from uuid import uuid4

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds import docker_egress
from molecule_api.bonds.docker_sandbox import (
    DockerSandboxProvider,
    resolve_publish_ports,
    with_transient_retry,
)
from molecule_api.bonds.docker_sandbox_engine import DockerSandboxError
from molecule_api.code_sandbox import CodeSandbox, Sandbox, sandbox_capability

IMAGE = (
    "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"
)


def test_sandbox_scopes_named_providers_and_feature_detection():
    class MinimalSandboxProvider:
        async def create(self, _):
            raise AssertionError("The registry does not provision on bond registration")

        async def get(self, _):
            return None

        async def list(self, _):
            return []

        async def destroy(self, _):
            return None

    existing = MinimalSandboxProvider()
    first, second = CodeSandbox(BondRegistry()), CodeSandbox(BondRegistry())
    with pytest.raises(LookupError, match="named provider"):
        first.require_provider("test")
    first.set_provider(existing, "test")
    assert first.get_provider() is None and first.require_provider("test") is existing
    assert first.has_provider("test") and not second.has_provider("test")
    assert sandbox_capability(existing, "read_only") is None
    first.set_provider(existing)
    assert first.require_provider() is existing
    assert resolve_publish_ports() == [4000, 5173]
    assert resolve_publish_ports([8090, 8090, 8091]) == [8090, 8091]
    with pytest.raises(ValueError, match="ports"):
        resolve_publish_ports([65536])


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1",
    reason="Requires a writable local Docker socket and fixture image",
)
async def test_live_docker_sandbox_exec_files_preview_and_cleanup():
    scope = "fixture-" + uuid4().hex[:12]
    provider = DockerSandboxProvider(
        scope=scope, base_image=IMAGE, default_memory_mb=128
    )
    volume = scope + "-workspace"
    sandbox = None
    try:
        await provider.create_volume(volume)
        assert await provider.volume_exists(volume)
        assert (await provider.list_volumes())[0]["attached"] is False
        sandbox = await provider.create(
            {
                "projectId": "fixture-project",
                "volumeName": volume,
                "publishPorts": [8123],
                "command": ["httpd", "-f", "-p", "8123", "-h", "/workspace"],
                "labels": {"purpose": "fixture", "userId": "owner"},
                "env": {"TEST_LANGUAGE": "Molecule"},
            }
        )
        assert isinstance(sandbox, Sandbox) and sandbox.status == "running"
        assert (await provider.list_volumes({"attached": True}))[0]["name"] == volume
        assert await provider.list("some-other-owner") == []
        assert (await provider.list("owner"))[0].id == sandbox.id
        assert await provider.get("invalid") is None
        result = await sandbox.exec(
            'printf "%s" "$TEST_LANGUAGE"; printf fixture-stderr >&2; exit 7'
        )
        assert result == {
            "stdout": "Molecule",
            "stderr": "fixture-stderr",
            "exitCode": 7,
        }
        stdout, stderr = [], []
        closed = asyncio.Event()
        shell = await sandbox.spawn(
            'read -r input; printf "received %s" "$input"; printf "fixture-stderr" >&2',
            {"cwd": "/workspace"},
        )
        shell.on_stdout(stdout.append)
        shell.on_stderr(stderr.append)
        shell.on_close(closed.set)
        shell.write("Unicode ✓\n")
        await asyncio.wait_for(closed.wait(), 10)
        assert "".join(stdout) == "received Unicode ✓"
        assert "".join(stderr) == "fixture-stderr"

        output, terminal_ready, terminal_closed = [], asyncio.Event(), asyncio.Event()
        terminal = await sandbox.spawn(
            'printf "ready"; read -r input; '
            "for i in 1 2 3 4 5 6 7 8 9 10; do "
            'size=$(stty size); [ "$size" = "35 94" ] && break; sleep 0.05; done; '
            'printf "%s" "$size"; printf "terminal stderr" >&2',
            {"pty": {"cols": 80, "rows": 24}},
        )

        def receive(data):
            output.append(data)
            if "ready" in "".join(output):
                terminal_ready.set()

        terminal.on_stdout(receive)
        terminal.on_close(terminal_closed.set)
        await asyncio.wait_for(terminal_ready.wait(), 10)
        terminal.resize({"cols": 94, "rows": 35})
        terminal.write("close\n")
        await asyncio.wait_for(terminal_closed.wait(), 10)
        assert "35 94" in "".join(output) and "terminal stderr" in "".join(output)

        kill_ready, killed = asyncio.Event(), asyncio.Event()
        held = await sandbox.spawn('printf "running"; exec sleep 60')
        held.on_stdout(lambda data: kill_ready.set())
        held.on_close(killed.set)
        await asyncio.wait_for(kill_ready.wait(), 10)
        held.kill()
        await asyncio.wait_for(killed.wait(), 10)
        event_list = []
        unsubscribe = sandbox.on_file_change(event_list.append)
        await sandbox.write_file("/workspace/index.html", "<p>live Docker fixture</p>")
        assert (
            await sandbox.read_file("/workspace/index.html")
            == "<p>live Docker fixture</p>"
        )
        payload = b"\x00\xfffixture\x00"
        await sandbox.write_file_bytes("/workspace/fixtures/data.bin", payload)
        assert await sandbox.read_file_bytes("/workspace/fixtures/data.bin") == payload
        assert [
            entry["name"] for entry in await sandbox.read_dir("/workspace/fixtures")
        ] == ["data.bin"]
        passive = await provider.read_only(sandbox.id)
        assert (
            passive is not None
            and await passive.read_file_bytes("/workspace/fixtures/data.bin") == payload
        )
        assert not hasattr(passive, "exec")
        assert sandbox.preview_url.startswith("http://127.0.0.1:")
        async with httpx.AsyncClient(trust_env=False) as client:
            response = await client.get(sandbox.preview_url)
            assert (
                response.status_code == 200
                and response.text == "<p>live Docker fixture</p>"
            )
        descriptors = await provider.find(
            {
                "projectId": "fixture-project",
                "labels": {"purpose": "fixture"},
                "statuses": ["running"],
            }
        )
        assert descriptors[0]["ports"][0]["sandboxPort"] == 8123
        with pytest.raises(DockerSandboxError) as missing:
            await sandbox.read_dir("/workspace/absent")
        assert missing.value.status == 404
        await sandbox.import_files(
            "/workspace/copied", await sandbox.export_files("/workspace/fixtures")
        )
        assert (
            await sandbox.read_file_bytes("/workspace/copied/fixtures/data.bin")
            == payload
        )
        await sandbox.delete_file("/workspace/fixtures/data.bin")
        assert [event["type"] for event in event_list] == ["create", "create", "delete"]
        unsubscribe()
        info = await provider.engine.json(
            "GET", "/info", "identify the test daemon's available controllers"
        )
        cgroups = info.get("CgroupDriver") != "none"
        limits = {"cpu": 0.5, "memoryMB": 128, "pidsLimit": 128}
        if cgroups and all(
            info.get(key) is not False
            for key in ("CPUCfsQuota", "MemoryLimit", "SwapLimit", "PidsLimit")
        ):
            await sandbox.set_resources(limits)
            updated = await provider.engine.json(
                "GET", f"/containers/{sandbox.id}/json", "verify the applied limits"
            )
            assert updated["HostConfig"]["NanoCpus"] == 500_000_000
            assert updated["HostConfig"]["Memory"] == 128 * 1024 * 1024
            assert updated["HostConfig"]["PidsLimit"] == 128
        else:
            with pytest.raises(ValueError, match="cannot enforce"):
                await sandbox.set_resources(limits)
        with pytest.raises(ValueError, match="resize"):
            await sandbox.set_resources({"diskMB": 128})
        outcome = await sandbox.hibernate()
        assert outcome["processesPreserved"] is cgroups
        assert sandbox.status == ("sleeping" if cgroups else "stopped")
        assert await provider.read_only(sandbox.id) is None
        resumed = await sandbox.resume()
        assert resumed["processesPreserved"] is cgroups and sandbox.status == "running"
        await sandbox.stop()
        assert sandbox.status == "stopped"
        await sandbox.wake()
        assert sandbox.status == "running"
        with pytest.raises(ValueError, match="unsupported path"):
            bad = io.BytesIO()
            with tarfile.open(fileobj=bad, mode="w") as archive:
                archive.addfile(tarfile.TarInfo("/absolute-file"))
            await sandbox.import_files("/workspace", _chunks(bad.getvalue()))
        await provider.destroy(sandbox.id)
        assert await provider.get(
            sandbox.id
        ) is None and not await provider.volume_exists(volume)
    finally:
        if sandbox is not None:
            await provider.destroy(sandbox.id)
        await provider.remove_volume(volume)
        await provider.engine.bytes(
            "DELETE",
            f"/networks/{provider.network}",
            "remove fixture network",
            acceptable=(404,),
        )
        await provider.aclose()


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1",
    reason="Requires a writable local Docker socket and fixture image",
)
async def test_live_docker_templates_capture_workspace_and_preserve_image_ownership(
    run_original_provider,
    monkeypatch,
):
    scope = "template-fixture-" + uuid4().hex[:10]
    repository = scope + "-images"
    monkeypatch.delenv("SANDBOX_TEMPLATE_REGISTRY", raising=False)
    provider = DockerSandboxProvider(
        scope=scope,
        base_image=IMAGE,
        template_repository=repository,
    )
    other = DockerSandboxProvider(
        scope=scope + "-other",
        base_image=IMAGE,
        template_repository=repository,
    )
    source, restored = None, None
    workspace, restore_volume = scope + "-source", scope + "-restore"
    template_id = "fixture-version"
    try:
        source = await provider.create(
            {
                "projectId": "template-source",
                "volumeName": workspace,
                "command": ["tail", "-f", "/dev/null"],
                "publishPorts": [8123],
            }
        )
        await source.write_file("/workspace/receipt.txt", "private local test fixture")
        template = await provider.commit_template(
            {
                "sandboxId": source.id,
                "templateId": template_id,
                "label": "Workspace fixture",
                "capturePaths": ["/workspace/receipt.txt"],
            }
        )
        assert template["ref"] == repository + ":" + template_id
        assert template["inUse"] is False and template["label"] == "Workspace fixture"
        assert template["sizeBytes"] > 0 and template["createdAt"]
        assert [
            item["id"]
            for item in await provider.list_templates({"idPrefix": "fixture-"})
        ] == [template_id]
        assert await provider.list_templates({"idPrefix": "other-"}) == []
        assert await other.get_template(template_id) is None
        assert await other.list_templates() == []
        with pytest.raises(DockerSandboxError) as denied:
            await other.commit_template(
                {"sandboxId": source.id, "templateId": template_id}
            )
        assert denied.value.status == 404
        restored = await provider.create(
            {
                "projectId": "template-restore",
                "volumeName": restore_volume,
                "templateId": template_id,
                "command": ["tail", "-f", "/dev/null"],
                "publishPorts": [8124],
            }
        )
        assert (
            await restored.read_file("/workspace/receipt.txt")
            == "private local test fixture"
        )
        assert (await provider.get_template(template_id))["inUse"] is True
        assert (await provider.describe(restored.id))["templateRef"] == template["ref"]
        if fixture := os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR"):
            native = await run_original_provider(
                "bonds/code-sandbox/docker",
                """
                const original = provider.createProvider({
                  socketPath:data.socket, templateRepository:data.repository,
                  labelPrefix:'molecule', baseImage:data.image,
                });
                const item = await original.getTemplate(data.templateId);
                const listed = await original.listTemplates({idPrefix:'fixture-'});
                console.log(JSON.stringify({item,listed}));
                """,
                {
                    "socket": os.getenv("DOCKER_SOCKET_PATH") or "/var/run/docker.sock",
                    "repository": repository,
                    "image": IMAGE,
                    "templateId": template_id,
                },
                fixtures=(fixture,),
            )
            assert native == {
                "item": await provider.get_template(template_id),
                "listed": await provider.list_templates({"idPrefix": "fixture-"}),
            }
        await restored.stop()
        assert await provider.read_only(restored.id) is None
        with pytest.raises(ValueError, match="used by a sandbox"):
            await provider.remove_template(template_id)
        capacity = await provider.capacity()
        assert capacity["admits"] is None and capacity["detail"].startswith(
            "Measured the host"
        )
        assert all(value >= 0 for value in capacity["headroom"].values())
        with pytest.raises(ValueError, match="template_registry"):
            await provider.publish_template(template_id)
        monkeypatch.setenv("SANDBOX_EGRESS_PROBE_TARGETS", "127.0.0.1:9")
        monkeypatch.setenv("SANDBOX_EGRESS_LISTENER_READY_MS", "100")
        result = await provider.verify_egress()
        assert result["state"] == "inconclusive"
    finally:
        if restored:
            await provider.destroy(restored.id)
        if source:
            await provider.destroy(source.id)
        await provider.remove_template(template_id)
        await provider.remove_volume(workspace)
        await provider.remove_volume(restore_volume)
        await provider.engine.bytes(
            "DELETE",
            f"/networks/{provider.network}",
            "remove fixture network",
            acceptable=(404,),
        )
        await provider.aclose()
        await other.aclose()


async def test_docker_tcp_endpoint_is_explicit_and_capacity_does_not_guess(
    provider_http_fixture, monkeypatch
):
    async def daemon(request):
        assert request.url.path == "/v1.47/info"
        return httpx.Response(200, json={"Name": "local Docker fixture"})

    async with provider_http_fixture(daemon) as endpoint:
        monkeypatch.setenv("NODE_ENV", "production")
        monkeypatch.delenv("MOL_DOCKER_ALLOW_PLAIN_TCP", raising=False)
        monkeypatch.setenv("DOCKER_HOST", endpoint.replace("http://", "tcp://"))
        implicit = DockerSandboxProvider()
        explicit = DockerSandboxProvider(
            host="127.0.0.1", port=int(endpoint.rsplit(":", 1)[1])
        )
        try:
            with pytest.raises(ValueError, match="unencrypted TCP"):
                await implicit.engine.json("GET", "/info", "test Docker endpoint")
            capacity = await explicit.capacity()
            assert capacity["admits"] is None and capacity["headroom"] == {}
            assert "over a TCP endpoint" in capacity["detail"]
            assert (await explicit.engine.json("GET", "/info", "test Docker endpoint"))[
                "Name"
            ] == "local Docker fixture"
        finally:
            await implicit.aclose()
            await explicit.aclose()


async def test_docker_egress_verdict_requires_both_witnesses(monkeypatch):
    monkeypatch.setenv("SANDBOX_EGRESS_PROBE_TARGETS", "127.0.0.1:8443")
    for outbound, inbound, expected in [
        (9, None, "open"),
        (None, 9, "open"),
        (0, 0, "filtered"),
        (None, 0, "inconclusive"),
        (0, None, "inconclusive"),
    ]:

        async def probe(*_args, status=outbound):
            return status

        async def host_probe(*_args, status=inbound):
            return status, "host fixture"

        monkeypatch.setattr(docker_egress, "_probe", probe)
        monkeypatch.setattr(docker_egress, "_host_probe", host_probe)
        observation = await docker_egress.verify_docker_egress(
            None, "node:22-slim", "fixture"
        )
        assert observation["state"] == expected
        assert ("remediation" in observation) is (expected != "filtered")


async def test_docker_transport_retries_adopt_created_containers():
    requests = []

    async def create():
        requests.append("create")
        raise DockerSandboxError("create container", None, transient=True)

    async def adopt():
        requests.append("adopt")
        return {"Id": "fixture"}

    result = await with_transient_retry(create, label="fixture", on_retry=adopt)
    assert result == {"Id": "fixture"} and requests == ["create", "adopt"]

    async def missing():
        requests.append("inspect")
        raise DockerSandboxError("inspect container", 404)

    with pytest.raises(DockerSandboxError) as failure:
        await with_transient_retry(missing, label="fixture", on_retry=adopt)
    assert failure.value.status == 404 and requests == ["create", "adopt", "inspect"]


async def test_docker_template_registry_reconciles_tagged_images(provider_http_fixture):
    operations = []
    fixture_auth = uuid4().hex
    label = {"molecule.sandbox.scope": "fixture", "molecule.template.id": "template"}

    async def daemon(request):
        path = request.url.path.removeprefix("/v1.47")
        if path == "/containers/json":
            return httpx.Response(200, json=[])
        if (
            request.method == "GET"
            and path.startswith("/images/")
            and path.endswith("/json")
        ):
            return httpx.Response(
                200, json={"Id": "sha256:fixture", "Config": {"Labels": label}}
            )
        if path.endswith("/tag"):
            operations.append(
                ("tag", request.url.params["repo"], request.url.params["tag"])
            )
            return httpx.Response(201)
        if path.endswith("/push"):
            assert request.headers.get("x-registry-auth") == fixture_auth
            operations.append(("push", request.url.params["tag"]))
            return httpx.Response(200, content=b'{"status":"pushed"}\n')
        if path == "/images/create":
            assert request.headers.get("x-registry-auth") == fixture_auth
            tag = request.url.params["tag"]
            operations.append(("pull", request.url.params["fromImage"], tag))
            if tag == "missing":
                return httpx.Response(200, content=b'{"error":"manifest unknown"}\n')
            return httpx.Response(200, content=b'{"status":"verified"}\n')
        return httpx.Response(404)

    async with provider_http_fixture(daemon) as endpoint:
        provider = DockerSandboxProvider(
            host="127.0.0.1",
            port=int(endpoint.rsplit(":", 1)[1]),
            scope="fixture",
            template_repository="test-templates",
            template_registry="registry.example.test",
            template_registry_auth=fixture_auth,
        )
        try:
            await provider.publish_template("template")
            fetched = await provider.fetch_template("template")
            assert fetched is not None and fetched["ref"] == "test-templates:template"
            assert await provider.fetch_template("missing") is None
            assert operations == [
                ("tag", "registry.example.test/test-templates", "template"),
                ("push", "template"),
                ("pull", "registry.example.test/test-templates", "template"),
                ("tag", "test-templates", "template"),
                ("pull", "registry.example.test/test-templates", "missing"),
            ]
        finally:
            await provider.aclose()


async def _chunks(data: bytes):
    yield data
