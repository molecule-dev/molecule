"""Compose configuration contracts and an optional disposable local stack."""

import json
import os
import socket
from collections.abc import Sequence
from contextlib import ExitStack
from pathlib import Path

import httpx
import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.docker_compose_staging import (
    DockerComposeStaging,
    container_status,
    fallback_port,
    is_container_healthy,
    parse_compose_version,
)
from molecule_api.command_process import CommandResult, run_command
from molecule_api.staging import Staging, StagingDriverConfig, StagingEnvironment

FIXTURE_IMAGE = (
    "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"
)


def make_environment() -> StagingEnvironment:
    with ExitStack() as sockets:
        ports = []
        for _ in range(3):
            listener = sockets.enter_context(socket.socket())
            listener.bind(("127.0.0.1", 0))
            ports.append(listener.getsockname()[1])
    return {
        "slug": "feature",
        "branch": "feature",
        "type": "staging",
        "name": "feature",
        "createdAt": "2026-12-07T00:00:00Z",
        "driver": "docker-compose",
        "driverMeta": dict(zip(("apiPort", "appPort", "dbPort"), ports, strict=True)),
    }


async def test_compose_contract(tmp_path):
    env = make_environment()
    config: StagingDriverConfig = {
        "name": "fixture",
        "projectPath": str(tmp_path),
        "envOverrides": {"VITE_FEATURE": "one", "PRIVATE_SETTING": "quoted'$value"},
    }
    calls = []

    async def fake_run(args, cwd, timeout):
        calls.append(tuple(args))
        if args == ("docker", "compose", "version"):
            return CommandResult(0, "Docker Compose version v2.23.1")
        if "ps" in args:
            return CommandResult(
                0,
                '{"Service":"api","State":"running","Health":"healthy"}\n'
                '{"Service":"app","State":"running","Health":"starting"}',
            )
        if "logs" in args:
            return CommandResult(0, "app-1 | line one\napp-1 | line two\n")
        return CommandResult(0)

    provider = DockerComposeStaging(runner=fake_run)
    registry = Staging(BondRegistry())
    registry.set_provider(provider)
    assert registry.get_provider() is provider
    assert await provider.check_prerequisites() == {
        "met": False,
        "missing": ["docker-compose >= 2.24 (found 2.23)"],
    }
    assert parse_compose_version("Docker Compose version v2.40.3") == (2, 40)
    assert fallback_port(4001, "feature") == 4046
    assert container_status(None) == "not found"
    assert is_container_healthy({"State": "running", "Health": ""})
    urls = await provider.up(env, config)
    stage = tmp_path / ".molecule" / "staging" / env["slug"]
    settings = tmp_path / ".env.staging.feature"
    generated = json.loads((stage / "compose.yml").read_text())
    assert settings.stat().st_mode & 0o777 == 0o600
    assert "PRIVATE_SETTING='quoted\\'$value'" in settings.read_text()
    assert "quoted" not in (stage / "Dockerfile.app").read_text()
    assert "uv sync --locked" in (stage / "Dockerfile.api").read_text()
    assert generated["services"]["app"]["build"]["args"]["VITE_API_URL"] == "/api"
    assert (
        generated["services"]["app"]["build"]["args"]["VITE_FEATURE"]
        == "${VITE_FEATURE:-}"
    )
    assert "127.0.0.1:" in generated["services"]["db"]["ports"][0]
    assert (await provider.list(config))[0]["appUrl"] == urls["app"]
    assert await provider.health(env, config) == {
        "healthy": False,
        "api": {"status": "healthy"},
        "app": {"status": "starting"},
    }
    with pytest.raises(ValueError, match="without follow"):
        await provider.logs(env, config, {"follow": True})
    assert await provider.logs(env, config, {"service": "app", "tail": 2}) == {
        "lines": ["app-1 | line one", "app-1 | line two"],
        "service": "app",
    }
    assert calls[-1][-5:] == ("logs", "--no-color", "--tail", "2", "app")
    with pytest.raises(ValueError, match="slugs"):
        await provider.up({**env, "slug": "../outside"}, config)
    await provider.down(env, config)
    assert not settings.exists() and await provider.list(config) == []


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_DOCKER_COMPOSE") != "1",
    reason="Requires Docker Compose, local PostgreSQL and pinned CPU fixture images",
)
async def test_live_docker_compose_lifecycle(tmp_path):
    env = make_environment()
    config: StagingDriverConfig = {"name": "fixture", "projectPath": str(tmp_path)}
    for path in ("api", "app"):
        (tmp_path / path).mkdir()
    checked_data_plane = False

    async def fixture_images(
        args: Sequence[str], cwd: Path | None, timeout: float
    ) -> CommandResult:
        nonlocal checked_data_plane
        if "up" not in args:
            return await run_command(args, cwd=cwd, timeout=timeout)
        compose = Path(args[args.index("-f") + 1])
        prefix = list(args[: args.index("up")])
        validation = await run_command(
            [*prefix, "config", "--quiet"], cwd=cwd, timeout=20
        )
        assert validation.code == 0, "Generated Compose must pass native validation"
        data = json.loads(compose.read_text())
        for name, port, route in [("api", 4000, "/health/ready"), ("app", 80, "/")]:
            service = data["services"][name]
            service.pop("build")
            service["image"] = FIXTURE_IMAGE
            service["command"] = [
                "sh",
                "-c",
                (
                    f"mkdir -p /www/health; echo fixture-{name}; "
                    f"echo {name} >/www/index.html; echo {name} >/www/health/ready; "
                    f"exec httpd -f -p {port} -h /www"
                ),
            ]
            service["healthcheck"]["test"] = [
                "CMD",
                "wget",
                "-Y",
                "off",
                "--spider",
                "-q",
                f"http://127.0.0.1:{port}{route}",
            ]
            service["healthcheck"]["interval"] = "1s"
        compose.write_text(json.dumps(data))
        result = await run_command(
            [*prefix, "up", "--wait", "--no-build"], cwd=cwd, timeout=80
        )
        if result.code:
            states = await run_command(
                [*prefix, "ps", "--all", "--format", "json"], cwd=cwd, timeout=20
            )
            rows = [
                json.loads(line) for line in states.stdout.splitlines() if line.strip()
            ]
            status = [
                (row["Service"], row["State"], row["Health"], row["ExitCode"])
                for row in rows
            ]
            diagnostic = await run_command(
                [*prefix, "logs", "--tail", "30", "--no-color", "db"],
                cwd=cwd,
                timeout=20,
            )
            categories = [
                message
                for message in (
                    "No space left on device",
                    "Permission denied",
                    "Operation not permitted",
                    "database files are incompatible",
                    "could not bind",
                    "directory exists but is not empty",
                    "address already in use",
                    "port is already allocated",
                    "resource temporarily unavailable",
                    "could not create",
                    "could not write",
                    "error response from daemon",
                )
                if message.lower() in (diagnostic.stdout + result.stderr).lower()
            ]
            pytest.fail(
                f"Fixture services failed to start: {status}, database error categories: {categories}"
            )
        query = await run_command(
            [
                *prefix,
                "exec",
                "-T",
                "db",
                "psql",
                "-U",
                "dev",
                "-d",
                "molecule",
                "-Atqc",
                "SELECT 7",
            ],
            cwd=cwd,
            timeout=20,
        )
        checked_data_plane = query.code == 0 and query.stdout.strip() == "7"
        return result

    provider = DockerComposeStaging(runner=fixture_images)
    assert await provider.check_prerequisites() == {"met": True, "missing": []}
    try:
        urls = await provider.up(env, config)
        assert checked_data_plane
        assert (await provider.health(env, config))["healthy"]
        async with httpx.AsyncClient(trust_env=False) as client:
            assert (
                await client.get(urls["api"] + "/health/ready")
            ).text.strip() == "api"
            assert (await client.get(urls["app"])).text.strip() == "app"
        assert (await provider.list(config))[0]["slug"] == env["slug"]
        logs = await provider.logs(env, config, {"service": "api", "tail": 1})
        assert any("fixture-api" in line for line in logs["lines"])
    finally:
        await provider.down(env, config)
    assert await provider.list(config) == []
