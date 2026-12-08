"""Compose configuration contracts and an optional disposable local stack."""

import asyncio
import json
import os
import socket
from collections.abc import Sequence
from contextlib import ExitStack
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.docker_compose_staging import (
    ApiDeploymentArtifactOptions,
    DockerComposeStaging,
    container_status,
    fallback_port,
    generate_api_deployment_artifacts,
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
    nginx = (stage / "nginx.conf").read_text()
    assert 'add_header Cache-Control "no-cache"' in nginx
    assert 'add_header Cache-Control "public, max-age=31536000, immutable"' in nginx
    assert "proxy_pass http://api:4000;" in nginx and "proxy_buffering off;" in nginx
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


def test_python_deployment_artifacts_validate_runtime_layout():
    files = generate_api_deployment_artifacts(
        ApiDeploymentArtifactOptions(
            runtime_directory="api",
            runtime_paths=("api/app.py", "web/dist", "api/app.py"),
            build_command=("python", "-c", "print('ready')"),
            runtime_command=("uvicorn", "app:app", "--port", "5000"),
            build_packages=("libpq-dev", "git"),
            runtime_packages=("libpq5",),
            port=5000,
        )
    )
    assert set(files) == {"Dockerfile", ".dockerignore", ".molecule/deploy/build.sh"}
    dockerfile, build = files["Dockerfile"], files[".molecule/deploy/build.sh"]
    assert build in dockerfile and "uv sync --locked --no-dev --project api" in build
    assert "git make g++ libpq-dev" in build
    assert dockerfile.count('"/srv/api/api/app.py"') == 2
    assert 'CMD ["uvicorn", "app:app", "--port", "5000"]' in dockerfile
    assert "USER 10001:10001\nWORKDIR /srv/api/api\nEXPOSE 5000" in dockerfile
    assert "**/.keys" in files[".dockerignore"] and "**/.venv" in files[".dockerignore"]
    for options in (
        ApiDeploymentArtifactOptions(runtime_paths=("../outside",)),
        ApiDeploymentArtifactOptions(runtime_paths=(".",)),
        ApiDeploymentArtifactOptions(runtime_command=("",)),
        ApiDeploymentArtifactOptions(build_command=("sh", "line\nbreak")),
        ApiDeploymentArtifactOptions(python_image="python\nRUN other"),
        ApiDeploymentArtifactOptions(runtime_packages=("bad package",)),
        ApiDeploymentArtifactOptions(port=0),
    ):
        with pytest.raises(ValueError):
            generate_api_deployment_artifacts(options)


@pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_BUILD_PYTHON_ARTIFACT") != "1",
    reason="Requires native Docker BuildKit and the pinned Python and uv images",
)
async def test_live_generated_python_api_image(tmp_path):
    context = tmp_path / "context"
    context.mkdir()
    api = context / "api"
    api.mkdir()
    (api / "pyproject.toml").write_text(
        '[project]\nname = "staging-artifact-fixture"\nversion = "0.0.0"\n'
        'requires-python = ">=3.12,<3.13"\n'
        'dependencies = ["fastapi==0.165.2", "uvicorn==0.55.0"]\n'
    )
    (api / "app.py").write_text(
        "from os import getuid\nfrom fastapi import FastAPI\napp = FastAPI()\n"
        '@app.get("/health/ready")\ndef ready():\n'
        '    return {"ready": True, "uid": getuid()}\n'
    )
    locked = await run_command(["uv", "lock", "--python", "3.12"], cwd=api, timeout=60)
    assert locked.code == 0, "The fixture dependency lock must resolve"
    for relative, content in generate_api_deployment_artifacts(
        ApiDeploymentArtifactOptions(
            runtime_directory="api", runtime_paths=("api/app.py",)
        )
    ).items():
        file = context / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)
    image = f"molecule-python-artifact-{uuid4().hex[:12]}"
    build_args = ["docker", "build", "--progress", "plain", "--tag", image]
    if (build_ca := os.getenv("CODEX_PROXY_CERT")) and Path(build_ca).is_file():
        build_args.extend(["--secret", f"id=molecule-build-ca,src={build_ca}"])
    try:
        build = await run_command(
            [*build_args, "."],
            cwd=context,
            timeout=360,
        )
        (tmp_path / "build.log").write_text(build.stdout + build.stderr)
        assert build.code == 0, (
            "The generated Python Dockerfile must build with the fixture lock"
        )
        started = await run_command(
            [
                "docker",
                "run",
                "--detach",
                "--name",
                image,
                "-p",
                "127.0.0.1::4000",
                image,
            ],
            timeout=30,
        )
        assert started.code == 0, "The generated Python image must start"
        binding = await run_command(["docker", "port", image, "4000/tcp"], timeout=10)
        assert binding.code == 0 and binding.stdout.startswith("127.0.0.1:")
        target = f"http://{binding.stdout.strip()}/health/ready"
        async with httpx.AsyncClient(trust_env=False, timeout=2) as client:
            async with asyncio.timeout(20):
                while True:
                    try:
                        reply = await client.get(target)
                        break
                    except httpx.TransportError:
                        await asyncio.sleep(0.2)
        assert reply.status_code == 200 and reply.json() == {
            "ready": True,
            "uid": 10001,
        }
    finally:
        await run_command(["docker", "container", "rm", "-f", image], timeout=30)
        await run_command(["docker", "image", "rm", image], timeout=30)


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
