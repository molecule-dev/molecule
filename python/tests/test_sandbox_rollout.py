"""Sandbox rollout readiness gates and a disposable Docker blue-green deployment."""

import os
from uuid import uuid4

import httpx
import pytest

from molecule_api.bonds.default_rollout import run_grow_then_shrink
from molecule_api.bonds.docker_sandbox import DockerSandboxProvider
from molecule_api.bonds.sandbox_rollout import (
    SandboxInstances,
    probe_sandbox_readiness,
    sigterm_node_processes_command,
)

IMAGE = (
    "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"
)


@pytest.mark.parametrize(
    ("status", "attempts", "expected"),
    [(404, 2, True), (405, 2, True), (200, 1, True), (503, 1, False)],
)
async def test_sandbox_readiness_falls_back_only_when_legacy_health_is_expected(
    status, attempts, expected
):
    paths = []

    def handle(request):
        paths.append(request.url.path)
        return httpx.Response(status if request.url.path.endswith("/ready") else 200)

    instance = {"id": "fixture", "upstreamUrl": "http://example.test/", "sandbox": None}
    assert (
        await probe_sandbox_readiness(instance, transport=httpx.MockTransport(handle))
        is expected
    )
    assert paths == ["/health/ready", "/health"][:attempts]
    assert not await probe_sandbox_readiness(
        {**instance, "upstreamUrl": "invalid"}, transport=httpx.MockTransport(handle)
    )
    command = sigterm_node_processes_command(1001)
    assert "node|nodejs" in command and "kill -TERM" in command and " + 2 " in command


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1",
    reason="Requires a writable local Docker socket and fixture image",
)
async def test_live_sandbox_rollout_gates_new_preview_before_draining_old():
    provider = DockerSandboxProvider(
        scope="roll-fixture-" + uuid4().hex[:10],
        base_image=IMAGE,
        default_memory_mb=128,
    )
    provisioned = []
    steps = []
    try:

        async def launch(index):
            sandbox = await provider.create(
                {
                    "projectId": "fixture-rollout",
                    "publishPorts": [8123],
                    "command": ["httpd", "-f", "-p", "8123", "-h", "/workspace"],
                }
            )
            provisioned.append(sandbox.id)
            await sandbox.write_file("/workspace/health", f"fixture {index}")
            return sandbox, sandbox.preview_url

        async def join(instance):
            assert await probe_sandbox_readiness(instance)
            steps.append(("join", instance["id"]))

        async def leave(instance):
            steps.append(("leave", instance["id"]))

        adapter = SandboxInstances(
            provider,
            launch=launch,
            join=join,
            leave=leave,
            drain_command="exit 0",
            readiness_poll_ms=10,
        )
        previous = await adapter.create(-1)
        assert await adapter.wait_ready(previous, 3000)
        result = await run_grow_then_shrink(
            {
                "provider": adapter,
                "current": [previous],
                "policy": {"replicas": 2, "readinessTimeoutMs": 3000, "drainMs": 3000},
            }
        )
        [replacement] = result["upstreams"]
        assert result["retired"] == [previous] and result["failures"] == []
        assert steps == [("join", replacement["id"]), ("leave", previous["id"])]
        assert await provider.get(
            previous["id"]
        ) is None and await probe_sandbox_readiness(replacement)
        assert len(await provider.find({"projectId": "fixture-rollout"})) == 1
    finally:
        for identifier in provisioned:
            await provider.destroy(identifier)
        await provider.engine.bytes(
            "DELETE",
            f"/networks/{provider.network}",
            "remove fixture network",
            acceptable=(404,),
        )
        await provider.aclose()
