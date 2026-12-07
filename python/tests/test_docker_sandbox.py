"""Optional live Docker sandbox lifecycle without touching unrelated containers."""

import io
import os
import tarfile
from uuid import uuid4

import httpx
import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.docker_sandbox import (
    DockerSandboxProvider,
    resolve_publish_ports,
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
            info.get(key)
            for key in ("CPUCfsQuota", "MemoryLimit", "SwapLimit", "PidsLimit")
        ):
            await sandbox.set_resources(limits)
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


async def _chunks(data: bytes):
    yield data
