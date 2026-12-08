"""Compose staging for Python ASGI and the standard Vite web scaffold."""

import asyncio
import json
import os
import re
import secrets
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from shlex import quote
from tempfile import NamedTemporaryFile
from typing import Any

from molecule_api.command_process import CommandResult, run_command
from molecule_api.staging import (
    EnvironmentHealth,
    EnvironmentLogs,
    EnvironmentUrls,
    LogOptions,
    Prerequisites,
    StagingDriverConfig,
    StagingEnvironment,
)

_STAGE = Path(".molecule/staging")
_SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
_KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_IMAGE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]*")
_CONTEXT_PATH = re.compile(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*")
_APT_PACKAGE = re.compile(r"[a-z0-9][a-z0-9+.-]*")
_REQUIRED_COMPOSE_VERSION = (2, 24)
NODE_DEPLOYMENT_IMAGE = "node:22.23.4-trixie-slim"
PYTHON_DEPLOYMENT_IMAGE = "python:3.12.14-slim"
_UV_IMAGE = "ghcr.io/astral-sh/uv:0.13.9"
_DOCKERIGNORE = """.git
**/.git
.molecule
.env
.env.*
**/.env
**/.env.*
!**/.env.example
.keys
**/.keys
node_modules
**/node_modules
.venv
**/.venv
**/coverage
**/test-results
**/__pycache__
**/*.pyc
*.log
"""


type ComposeRunner = Callable[
    [Sequence[str], Path | None, float], Awaitable[CommandResult]
]


async def _run(args: Sequence[str], cwd: Path | None, timeout: float) -> CommandResult:
    return await run_command(args, cwd=cwd, timeout=timeout)


def parse_compose_version(output: str) -> tuple[int, int] | None:
    match = re.search(r"\bv?([0-9]+)\.([0-9]+)(?:\.[0-9]+)?\b", output)
    return (int(match[1]), int(match[2])) if match else None


def is_compose_version_sufficient(version: tuple[int, int]) -> bool:
    return version >= _REQUIRED_COMPOSE_VERSION


def fallback_port(base: int, slug: str, count: int = 100) -> int:
    if count <= 0:
        raise ValueError("A staging port range must contain at least one port")
    # JavaScript's charCodeAt hashes the UTF-16 code units.
    digest = 0x811C9DC5
    units = slug.encode("utf-16-le", errors="surrogatepass")
    for offset in range(0, len(units), 2):
        unit = int.from_bytes(units[offset : offset + 2], "little")
        digest = ((digest ^ unit) * 0x01000193) & 0xFFFFFFFF
    return base + digest % count


def container_status(container: Mapping[str, Any] | None) -> str:
    if not container:
        return "not found"
    health = container.get("Health")
    return (
        health
        if isinstance(health, str) and health
        else str(container.get("State") or "unknown")
    )


def is_container_healthy(container: Mapping[str, Any] | None) -> bool:
    if not container:
        return False
    health = container.get("Health")
    return health == "healthy" if health else container.get("State") == "running"


@dataclass(frozen=True)
class ApiDeploymentArtifactOptions:
    """Explicit deployment facts for a standalone or workspace-root build."""

    python_image: str = PYTHON_DEPLOYMENT_IMAGE
    build_command: Sequence[str] | None = None
    runtime_command: Sequence[str] | None = None
    runtime_paths: Sequence[str] | None = None
    runtime_directory: str = "."
    build_packages: Sequence[str] = ()
    runtime_packages: Sequence[str] = ()
    port: int = 4000


def _context_path(path: str) -> str:
    if (
        not isinstance(path, str)
        or not _CONTEXT_PATH.fullmatch(path)
        or ".." in path.split("/")
    ):
        raise ValueError(
            "Artifact paths must be relative paths without traversal or substitutions"
        )
    return path


def _command(argv: Sequence[str]) -> tuple[str, ...]:
    if (
        isinstance(argv, (str, bytes))
        or not argv
        or not argv[0]
        or any(
            not isinstance(arg, str) or any(char in arg for char in "\0\r\n")
            for arg in argv
        )
    ):
        raise ValueError(
            "Commands must be nonempty arrays of single-line string arguments"
        )
    return tuple(argv)


def _apt_install(defaults: Sequence[str], extra: Sequence[str]) -> str:
    if isinstance(extra, (str, bytes)) or any(
        not isinstance(name, str) or not _APT_PACKAGE.fullmatch(name) for name in extra
    ):
        raise ValueError("System packages must be arrays of Debian package names")
    packages = " ".join(quote(name) for name in dict.fromkeys((*defaults, *extra)))
    return (
        "apt-get update\n"
        f"apt-get install -y --no-install-recommends {packages}\n"
        "rm -rf /var/lib/apt/lists/*"
    )


def generate_api_deployment_artifacts(
    options: ApiDeploymentArtifactOptions | None = None,
) -> dict[str, str]:
    """Render the locked, non-root Python build and its paired ignore file."""
    options = options or ApiDeploymentArtifactOptions()
    if not isinstance(options.python_image, str) or not _IMAGE.fullmatch(
        options.python_image
    ):
        raise ValueError("python_image must be one Debian/apt-based image reference")
    port = _compose_port(options.port)
    directory = _context_path(options.runtime_directory)
    root = "/srv/api"
    working_directory = root if directory == "." else f"{root}/{directory}"
    runtime = (
        _command(options.runtime_command)
        if options.runtime_command is not None
        else ("uvicorn", "app:app", "--host", "0.0.0.0", "--port", str(port))
    )
    if options.runtime_paths is None:
        copies = f'COPY --from=build --chown=10001:10001 ["{root}/", "{root}/"]'
    else:
        if isinstance(options.runtime_paths, (str, bytes)) or not options.runtime_paths:
            raise ValueError("runtime_paths must name built output")
        paths = tuple(dict.fromkeys(map(_context_path, options.runtime_paths)))
        if "." in paths:
            raise ValueError("Name runtime output paths explicitly")
        copies = "\n".join(
            f"COPY --from=build --chown=10001:10001 {json.dumps([f'{root}/{path}', f'{root}/{path}'])}"
            for path in (".venv", *paths)
        )
    prerequisites = _apt_install(
        ("ca-certificates", "git", "make", "g++"), options.build_packages
    )
    runtime_prerequisites = _apt_install(
        ("ca-certificates",), options.runtime_packages
    ).replace("\n", " && ")
    sync_target = f" --project {quote(directory)}" if directory != "." else ""
    build_script = f"""#!/bin/sh
set -eu
{prerequisites}
if [ -f /run/secrets/molecule-build-ca ]; then
  trust_bundle=$(mktemp)
  trap 'rm -f "$trust_bundle"' EXIT
  cat /etc/ssl/certs/ca-certificates.crt /run/secrets/molecule-build-ca > "$trust_bundle"
  export SSL_CERT_FILE="$trust_bundle"
fi
uv sync --locked --no-dev{sync_target} --system-certs
"""
    if options.build_command is not None:
        build_script += " ".join(map(quote, _command(options.build_command))) + "\n"
    return {
        "Dockerfile": f"""# syntax=docker/dockerfile:1
FROM {_UV_IMAGE} AS uv
FROM {options.python_image} AS build
WORKDIR {root}
ENV UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT={root}/.venv
COPY --from=uv /uv /usr/local/bin/uv
COPY . .
RUN --mount=type=secret,id=molecule-build-ca <<'MOLECULE_BUILD'
{build_script}MOLECULE_BUILD

FROM {options.python_image} AS runtime
WORKDIR {root}
RUN {runtime_prerequisites} && install -d -o 10001 -g 10001 {root} {working_directory}
ENV PATH={root}/.venv/bin:$PATH PYTHONUNBUFFERED=1 NODE_ENV=production PORT={port}
{copies}
USER 10001:10001
WORKDIR {working_directory}
EXPOSE {port}
CMD {json.dumps(runtime)}
""",
        ".molecule/deploy/build.sh": build_script,
        ".dockerignore": _DOCKERIGNORE,
    }


def generate_api_dockerfile(options: ApiDeploymentArtifactOptions | None = None) -> str:
    return generate_api_deployment_artifacts(options)["Dockerfile"]


def generate_app_dockerfile(env_vars: Mapping[str, str] | None = None) -> str:
    names = sorted({"VITE_API_URL", *(env_vars or {})})
    if any(not _KEY.fullmatch(name) or not name.startswith("VITE_") for name in names):
        raise ValueError("Staging client build variables must be VITE_* names")
    args = "\n".join(f"ARG {name}" for name in names)
    exports = "\n".join(f"ENV {name}=${name}" for name in names)
    return f"""FROM {NODE_DEPLOYMENT_IMAGE} AS build
WORKDIR /srv/project
COPY package.json package-lock.json ./
COPY app/package.json ./app/package.json
RUN npm ci --workspace app --include-workspace-root --no-audit --no-fund
COPY app ./app
{args}
{exports}
RUN npm run build --workspace app
FROM nginx:1.28-alpine
COPY --from=build /srv/project/app/dist /usr/share/nginx/html
COPY --from=staging nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
"""


def generate_nginx_conf() -> str:
    return """map $http_upgrade $molecule_proxy_connection {
  default upgrade;
  '' close;
}

server {
  listen 80;
  server_name localhost;
  root /usr/share/nginx/html;
  index index.html;
  location /api/ {
    proxy_pass http://api:4000;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $molecule_proxy_connection;
    proxy_buffering off;
  }
  location / {
    add_header Cache-Control "no-cache";
    try_files $uri $uri/ /index.html;
  }
  location ~ ^/(assets|_app/immutable)/ {
    add_header Cache-Control "public, max-age=31536000, immutable";
    try_files $uri =404;
  }
}
"""


@dataclass(frozen=True)
class ComposeGeneratorConfig:
    project: Path
    artifacts: Path
    api_port: int
    app_port: int
    db_port: int
    vite_keys: tuple[str, ...] = ()


def _safe_slug(slug: str) -> str:
    if not _SLUG.fullmatch(slug):
        raise ValueError(
            "Staging slugs must use lowercase letters, digits, and hyphens"
        )
    return slug


def _compose_port(port: object) -> int:
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("A staging port must be an integer in 1–65535")
    return port


def generate_compose_file(
    environment: StagingEnvironment, config: ComposeGeneratorConfig
) -> str:
    slug = _safe_slug(environment["slug"])
    api_port, app_port, db_port = map(
        _compose_port, (config.api_port, config.app_port, config.db_port)
    )
    if len({api_port, app_port, db_port}) != 3:
        raise ValueError("Staging requires three distinct published ports")
    args = {"VITE_API_URL": "/api"}
    for key in config.vite_keys:
        if not _KEY.fullmatch(key) or not key.startswith("VITE_"):
            raise ValueError("Staging client build variables must be VITE_* names")
        if key != "VITE_API_URL":
            args[key] = f"${{{key}:-}}"
    base = config.project
    artifacts = config.artifacts
    compose = {
        "services": {
            "api": {
                "build": {
                    "context": str(base / "api"),
                    "dockerfile": str(artifacts / "Dockerfile.api"),
                },
                "ports": [f"127.0.0.1:{api_port}:4000"],
                "env_file": [
                    {"path": str(base / ".env"), "required": False},
                    {"path": str(base / ".env.staging"), "required": False},
                    {"path": str(base / f".env.staging.{slug}"), "required": True},
                ],
                "environment": {
                    "DATABASE_URL": "postgresql://dev:${STAGING_DB_PASSWORD:?staging database password required}@db:5432/molecule",
                    "PORT": "4000",
                    "NODE_ENV": "staging",
                    "STAGING_SLUG": slug,
                },
                "depends_on": {"db": {"condition": "service_healthy"}},
                "healthcheck": {
                    "test": [
                        "CMD",
                        "python",
                        "-c",
                        "import urllib.request; urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http://127.0.0.1:4000/health/ready', timeout=4).close()",
                    ],
                    "interval": "5s",
                    "timeout": "5s",
                    "retries": 5,
                    "start_period": "10s",
                },
            },
            "app": {
                "build": {
                    "context": str(base),
                    "dockerfile": str(artifacts / "Dockerfile.app"),
                    "additional_contexts": {"staging": str(artifacts)},
                    "args": args,
                },
                "ports": [f"127.0.0.1:{app_port}:80"],
                "depends_on": {"api": {"condition": "service_healthy"}},
                "healthcheck": {
                    "test": [
                        "CMD",
                        "wget",
                        "-Y",
                        "off",
                        "--spider",
                        "-q",
                        "http://127.0.0.1/",
                    ],
                    "interval": "5s",
                    "timeout": "5s",
                    "retries": 5,
                },
            },
            "db": {
                "image": "postgres:17-alpine",
                "ports": [f"127.0.0.1:{db_port}:5432"],
                "environment": {
                    "POSTGRES_USER": "dev",
                    "POSTGRES_DB": "molecule",
                    "POSTGRES_PASSWORD": "${STAGING_DB_PASSWORD:?staging database password required}",
                },
                "volumes": ["database:/var/lib/postgresql/data"],
                "healthcheck": {
                    "test": ["CMD", "pg_isready", "-U", "dev", "-d", "molecule"],
                    "interval": "5s",
                    "timeout": "5s",
                    "retries": 10,
                },
            },
        },
        "volumes": {"database": {}},
    }
    return json.dumps(compose, indent=2) + "\n"


def _write(path: Path, text: str) -> None:
    with NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        prefix=f".{path.name}-",
        dir=path.parent,
        delete=False,
    ) as target:
        pending = Path(target.name)
        try:
            target.write(text)
            target.flush()
            os.replace(pending, path)
        finally:
            pending.unlink(missing_ok=True)


def _dotenv_value(value: str) -> str:
    if "\x00" in value:
        raise ValueError("Staging environment values must not contain null bytes")
    return "'" + value.replace("'", "\\'") + "'"


def _stage_name(project: Path, slug: str) -> str:
    return (
        f"molecule-{sha256(str(project).encode()).hexdigest()[:8]}-{_safe_slug(slug)}"
    )


def _compose_rows(stdout: str) -> list[dict[str, Any]]:
    try:
        payload = json.loads(stdout)
    except ValueError:
        payload = []
        for line in stdout.splitlines():
            try:
                payload.append(json.loads(line))
            except ValueError:
                continue
    if isinstance(payload, dict):
        return [payload]
    return (
        [record for record in payload if isinstance(record, dict)]
        if isinstance(payload, list)
        else []
    )


class DockerComposeStaging:
    name = "docker-compose"

    def __init__(self, *, runner: ComposeRunner = _run) -> None:
        self._run = runner
        self._lock = asyncio.Lock()

    @staticmethod
    def _files(project: Path, slug: str) -> tuple[Path, Path, Path]:
        slug = _safe_slug(slug)
        stage = project / _STAGE / slug
        compose, environment = stage / "compose.yml", project / f".env.staging.{slug}"
        if any(
            path.is_symlink()
            for path in (stage.parent.parent, stage.parent, stage, compose, environment)
        ):
            raise ValueError("Staging files cannot use symlinked paths")
        return stage, compose, environment

    async def check_prerequisites(self) -> Prerequisites:
        missing = []
        try:
            docker = await self._run(("docker", "--version"), None, 10)
            if docker.code:
                missing.append("docker")
        except (OSError, TimeoutError):
            missing.append("docker")
        try:
            plugin = await self._run(("docker", "compose", "version"), None, 10)
            if plugin.code:
                missing.append("docker-compose")
            elif (version := parse_compose_version(plugin.stdout)) is None:
                missing.append("docker-compose >= 2.24 (version unavailable)")
            elif not is_compose_version_sufficient(version):
                missing.append(
                    f"docker-compose >= 2.24 (found {version[0]}.{version[1]})"
                )
        except (OSError, TimeoutError):
            missing.append("docker-compose")
        return {"met": not missing, "missing": missing}

    async def _compose(
        self, project: Path, slug: str, args: Sequence[str], timeout: float = 20
    ) -> str:
        _, compose, environment = self._files(project, slug)
        argv = (
            "docker",
            "compose",
            "--project-name",
            _stage_name(project, slug),
            "--project-directory",
            str(project),
            "--env-file",
            str(environment),
            "-f",
            str(compose),
            *args,
        )
        try:
            result = await self._run(argv, project, timeout)
        except (OSError, TimeoutError):
            raise RuntimeError(f"Docker Compose {args[0]} could not complete") from None
        if result.code:
            raise RuntimeError(f"Docker Compose {args[0]} failed (exit {result.code})")
        return result.stdout

    def _prepare(
        self, env: StagingEnvironment, config: StagingDriverConfig, project: Path
    ) -> EnvironmentUrls:
        slug = _safe_slug(env["slug"])
        stage, compose, environment = self._files(project, slug)
        stage.mkdir(mode=0o700, parents=True, exist_ok=True)
        options = env.get("driverMeta", {})
        ports = [
            _compose_port(options.get(key, fallback_port(base, slug)))
            for key, base in (("apiPort", 4001), ("appPort", 5174), ("dbPort", 5433))
        ]
        api_port, app_port, db_port = ports
        definitions = dict(config.get("envOverrides", {}))
        if any(not _KEY.fullmatch(key) for key in definitions):
            raise ValueError("Invalid staging environment variable name")
        old = environment.read_text(encoding="utf-8") if environment.exists() else ""
        saved = re.search(r"(?m)^STAGING_DB_PASSWORD='([A-Za-z0-9_-]+)'$", old)
        db_password = saved[1] if saved else secrets.token_urlsafe(24)
        definitions.update(
            {
                "NODE_ENV": "staging",
                "PORT": str(api_port),
                "STAGING_SLUG": slug,
                "STAGING_BRANCH": env["branch"],
                "STAGING_DB_PASSWORD": db_password,
                "DATABASE_URL": f"postgresql://dev:{db_password}@127.0.0.1:{db_port}/molecule",
            }
        )
        _write(
            environment,
            "".join(
                f"{name}={_dotenv_value(value)}\n"
                for name, value in definitions.items()
            ),
        )
        vite = {
            key: value for key, value in definitions.items() if key.startswith("VITE_")
        }
        artifacts = generate_api_deployment_artifacts()
        for name, value in {
            "Dockerfile.api": artifacts["Dockerfile"],
            "Dockerfile.api.dockerignore": artifacts[".dockerignore"],
            "Dockerfile.app": generate_app_dockerfile(vite),
            "Dockerfile.app.dockerignore": _DOCKERIGNORE,
            "nginx.conf": generate_nginx_conf(),
        }.items():
            _write(stage / name, value)
        _write(
            compose,
            generate_compose_file(
                env,
                ComposeGeneratorConfig(
                    project, stage, api_port, app_port, db_port, tuple(vite)
                ),
            ),
        )
        return {
            "api": f"http://127.0.0.1:{api_port}",
            "app": f"http://127.0.0.1:{app_port}",
        }

    async def up(
        self, env: StagingEnvironment, config: StagingDriverConfig
    ) -> EnvironmentUrls:
        project = Path(config["projectPath"]).resolve()
        async with self._lock:
            urls = await asyncio.to_thread(self._prepare, env, config, project)
            await self._compose(project, env["slug"], ("up", "--wait", "--build"), 900)
            record: StagingEnvironment = {
                **env,
                "driver": self.name,
                "apiUrl": urls["api"],
                "appUrl": urls["app"],
            }
            stage, _, _ = self._files(project, env["slug"])
            await asyncio.to_thread(
                _write, stage / "environment.json", json.dumps(record, indent=2) + "\n"
            )
            return urls

    async def down(self, env: StagingEnvironment, config: StagingDriverConfig) -> None:
        project = Path(config["projectPath"]).resolve()
        async with self._lock:
            stage, compose, environment = self._files(project, env["slug"])
            if not compose.is_file():
                return
            await self._compose(
                project, env["slug"], ("down", "--volumes", "--remove-orphans"), 120
            )
            for file in (
                compose,
                environment,
                *(
                    stage / name
                    for name in (
                        "environment.json",
                        "Dockerfile.app",
                        "Dockerfile.app.dockerignore",
                        "Dockerfile.api",
                        "Dockerfile.api.dockerignore",
                        "nginx.conf",
                    )
                ),
            ):
                file.unlink(missing_ok=True)
            if not any(stage.iterdir()):
                stage.rmdir()

    async def health(
        self, env: StagingEnvironment, config: StagingDriverConfig
    ) -> EnvironmentHealth:
        _safe_slug(env["slug"])
        try:
            rows = _compose_rows(
                await self._compose(
                    Path(config["projectPath"]).resolve(),
                    env["slug"],
                    ("ps", "--all", "--format", "json"),
                )
            )
        except RuntimeError:
            return {
                "healthy": False,
                "api": {"status": "unreachable"},
                "app": {"status": "unreachable"},
            }
        statuses = {item.get("Service"): item for item in rows}
        api, app = statuses.get("api"), statuses.get("app")
        return {
            "healthy": is_container_healthy(api) and is_container_healthy(app),
            "api": {"status": container_status(api)},
            "app": {"status": container_status(app)},
        }

    async def logs(
        self,
        env: StagingEnvironment,
        config: StagingDriverConfig,
        options: LogOptions | None = None,
    ) -> EnvironmentLogs:
        options = options or {}
        if options.get("follow"):
            raise ValueError(
                "The staging log contract returns snapshots. Poll logs without follow."
            )
        service = options.get("service", "all")
        tail = options.get("tail", 100)
        if service not in {"api", "app", "all"} or type(tail) is not int or tail < 0:
            raise ValueError("Invalid staging log options")
        args = (
            "logs",
            "--no-color",
            "--tail",
            str(tail),
            *((service,) if service != "all" else ()),
        )
        output = await self._compose(
            Path(config["projectPath"]).resolve(), env["slug"], args
        )
        return {"lines": output.splitlines(), "service": service}

    async def list(self, config: StagingDriverConfig) -> list[StagingEnvironment]:
        root = Path(config["projectPath"]).resolve() / _STAGE
        if root.is_symlink() or root.parent.is_symlink():
            raise ValueError("Staging files cannot use symlinked paths")
        if not root.exists():
            return []
        records: list[StagingEnvironment] = []
        for directory in sorted(root.iterdir()):
            if directory.is_symlink() or not directory.is_dir():
                continue
            file = directory / "environment.json"
            if file.is_file() and not file.is_symlink():
                record = json.loads(
                    await asyncio.to_thread(file.read_text, encoding="utf-8")
                )
                if (
                    record.get("slug") == directory.name
                    and (directory / "compose.yml").is_file()
                ):
                    records.append(record)
        return records
