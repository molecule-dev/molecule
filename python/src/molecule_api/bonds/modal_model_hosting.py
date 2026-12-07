"""Modal model hosting through the Modal CLI and Python SDK."""

import asyncio
import json
import os
import re
import sys
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import httpx

from molecule_api.model_hosting import (
    CostEstimate,
    DeployOptions,
    EndpointScaling,
    ExpectedLoad,
    ModelEndpoint,
    ModelEndpointSpec,
    PriceBasis,
    ProviderCapabilities,
    assert_deployable,
)

MODAL_GPUS = (
    ("T4", 16),
    ("L4", 24),
    ("A10", 24),
    ("A100-40GB", 40),
    ("L40S", 48),
    ("A100-80GB", 80),
    ("H100", 80),
    ("H200", 141),
    ("B200", 180),
)
MODAL_CAPABILITIES: ProviderCapabilities = {
    "accelerators": ("cpu", *(name for name, _ in MODAL_GPUS)),
    "regions": ("us", "eu"),
    "scaleToZero": True,
    "idleTimeoutRange": (2, 1200),
    "platformAuth": True,
    "coldStartHint": "Containers boot in about one second, plus the model load",
}
MODAL_GPU_PRICES = {"T4": 0.000164, "L4": 0.000222}
MODAL_CPU_PRICE = 0.0000131
MODAL_MEMORY_PRICE = 0.00000222 / 3600
MODAL_FUNCTION_NAME = "serve"


@dataclass(frozen=True)
class RunResult:
    code: int
    stdout: str = ""
    stderr: str = ""


type ModalRunner = Callable[
    [Sequence[str], Mapping[str, str], Path | None], Awaitable[RunResult]
]


@dataclass(frozen=True)
class ModalConfig:
    token_id: str | None = field(default=None, repr=False)
    token_secret: str | None = field(default=None, repr=False)
    workspace: str | None = None
    environment: str | None = None
    environment_suffix: str | None = None
    proxy_token_id: str | None = field(default=None, repr=False)
    proxy_token_secret: str | None = field(default=None, repr=False)
    add_python: str | None = None
    modal_bin: str = "modal"
    python_bin: str = sys.executable
    startup_timeout_seconds: int = 600
    poll_interval_ms: int = 5000


def resolve_modal_config(
    config: ModalConfig | None = None, env: Mapping[str, str] | None = None
) -> ModalConfig:
    base = config or ModalConfig()
    environment = os.environ if env is None else env

    def configured(value: str | None, key: str) -> str | None:
        return value if value is not None else environment.get(f"MODAL_{key}")

    return replace(
        base,
        token_id=configured(base.token_id, "TOKEN_ID"),
        token_secret=configured(base.token_secret, "TOKEN_SECRET"),
        workspace=configured(base.workspace, "WORKSPACE"),
        environment=configured(base.environment, "ENVIRONMENT"),
        environment_suffix=configured(base.environment_suffix, "ENVIRONMENT_SUFFIX"),
        proxy_token_id=configured(base.proxy_token_id, "PROXY_TOKEN_ID"),
        proxy_token_secret=configured(base.proxy_token_secret, "PROXY_TOKEN_SECRET"),
    )


def endpoint_url(config: ModalConfig, label: str) -> str:
    if not config.workspace:
        return ""
    parts = (config.workspace, config.environment_suffix, label)
    if any(part and not re.fullmatch(r"[a-zA-Z0-9-]+", part) for part in parts):
        raise ValueError("model-hosting (modal): invalid endpoint DNS label")
    source = config.workspace
    if config.environment_suffix:
        source += f"-{config.environment_suffix}"
    return f"https://{source}--{label}.modal.run"


def gpu_for(spec: ModelEndpointSpec) -> str | None:
    accelerator = spec["accelerator"]
    if accelerator["kind"] == "cpu":
        return None
    if model := accelerator.get("model"):
        return model
    minimum = accelerator["minVramGb"]
    for model, memory in MODAL_GPUS:
        if memory >= minimum:
            return model
    raise ValueError(f"model-hosting (modal): no GPU with ≥ {minimum} GB")


def _secret_environment(spec: ModelEndpointSpec) -> dict[str, str]:
    return {
        f"MOLECULE_MODAL_SECRET_{index}": value
        for index, value in enumerate(spec.get("secretEnv", {}).values())
    }


def app_source(
    spec: ModelEndpointSpec,
    *,
    add_python: str | None = None,
    startup_timeout_seconds: int = 600,
) -> str:
    command = spec.get("command")
    if not command:
        raise ValueError(
            "model-hosting (modal): command is required to start the image server"
        )
    scaling = spec["scaling"]
    function: dict[str, Any] = {
        "gpu": gpu_for(spec),
        "cpu": spec.get("cpu"),
        "memory": spec.get("memoryMb"),
        "min_containers": scaling["minInstances"],
        "max_containers": scaling["maxInstances"],
        "scaledown_window": int(scaling["idleTimeoutSeconds"]),
        "timeout": 86400,
    }
    region = spec["region"]
    if region in ("us", "eu") or re.fullmatch(r"[a-z]+-[a-z]+-?\d*", region):
        function["region"] = region
    kwargs = [
        "image=image",
        *(f"{key}={value!r}" for key, value in function.items() if value is not None),
    ]
    if spec.get("secretEnv"):
        secrets = ", ".join(
            f"{key!r}: os.environ[{name!r}]"
            for key, name in zip(
                spec["secretEnv"], _secret_environment(spec), strict=True
            )
        )
        kwargs.append(f"secrets=[modal.Secret.from_dict({{{secrets}}})]")
    python_option = f", add_python={add_python!r}" if add_python else ""
    lines = [
        "import os",
        "import subprocess",
        "import modal",
        f"image = modal.Image.from_registry({spec['image']!r}{python_option}).env({dict(spec.get('env', {}))!r})",
        f"app = modal.App({spec['name']!r})",
        "",
        f"@app.function({', '.join(kwargs)})",
    ]
    if concurrency := scaling.get("concurrency"):
        lines.append(f"@modal.concurrent(max_inputs={concurrency})")
    private = spec["access"] == "private"
    lines.extend(
        (
            (
                f"@modal.web_server({spec['port']}, startup_timeout={startup_timeout_seconds}, "
                f"label={spec['name']!r}, requires_proxy_auth={private!r})"
            ),
            f"def {MODAL_FUNCTION_NAME}():",
            f"    subprocess.Popen({command!r})",
            "",
        )
    )
    return "\n".join(lines)


async def _run_modal(
    args: Sequence[str], environment: Mapping[str, str], cwd: Path | None
) -> RunResult:
    try:
        process = await asyncio.create_subprocess_exec(
            *args,
            env={**os.environ, **environment},
            cwd=cwd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError:
        raise RuntimeError(
            "model-hosting (modal): unable to execute the Modal command"
        ) from None
    try:
        async with asyncio.timeout(900):
            stdout, stderr = await process.communicate()
    except (TimeoutError, asyncio.CancelledError) as error:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await process.communicate()
        if isinstance(error, asyncio.CancelledError):
            raise
        raise RuntimeError("model-hosting (modal): command timed out") from None
    return RunResult(
        process.returncode or 0,
        stdout.decode(errors="replace"),
        stderr.decode(errors="replace"),
    )


class ModalClient:
    def __init__(
        self, config: ModalConfig | None = None, *, runner: ModalRunner = _run_modal
    ) -> None:
        self.config = resolve_modal_config(config)
        self._run = runner

    def command_env(self) -> dict[str, str]:
        config = self.config
        return {
            key: value
            for key, value in (
                ("MODAL_TOKEN_ID", config.token_id),
                ("MODAL_TOKEN_SECRET", config.token_secret),
                ("MODAL_ENVIRONMENT", config.environment),
            )
            if value is not None
        }

    @staticmethod
    def _require_success(result: RunResult, operation: str) -> None:
        if result.code:
            raise RuntimeError(
                f"model-hosting (modal): {operation} failed (exit {result.code})"
            )

    async def deploy(self, directory: Path, environment: Mapping[str, str]) -> None:
        result = await self._run(
            (self.config.modal_bin, "deploy", "app.py"),
            {**self.command_env(), **environment},
            directory,
        )
        self._require_success(result, "deploy")

    async def list_apps(self) -> list[dict[str, Any]]:
        result = await self._run(
            (self.config.modal_bin, "app", "list", "--json"), self.command_env(), None
        )
        self._require_success(result, "app list")
        try:
            rows = json.loads(result.stdout)
        except ValueError:
            raise RuntimeError("model-hosting (modal): invalid app list") from None
        return (
            [row for row in rows if isinstance(row, dict)]
            if isinstance(rows, list)
            else []
        )

    async def stop_app(self, app: str) -> None:
        result = await self._run(
            (self.config.modal_bin, "app", "stop", "--yes", "--", app),
            self.command_env(),
            None,
        )
        if result.code and not re.search(
            r"not found|already stopped|no app",
            result.stderr + result.stdout,
            re.IGNORECASE,
        ):
            self._require_success(result, "app stop")

    async def update_autoscaler(
        self, app: str, function: str, scaling: EndpointScaling
    ) -> None:
        source = (
            f"import modal; f = modal.Function.from_name({app!r}, {function!r}); "
            f"f.update_autoscaler(min_containers={int(scaling['minInstances'])}, "
            f"max_containers={int(scaling['maxInstances'])}, "
            f"scaledown_window={int(scaling['idleTimeoutSeconds'])})"
        )
        result = await self._run(
            (self.config.python_bin, "-c", source), self.command_env(), None
        )
        self._require_success(result, "autoscaler update")


def from_app_row(row: Mapping[str, Any], config: ModalConfig) -> ModelEndpoint | None:
    name = row.get("description")
    if not isinstance(name, str) or not name or row.get("state") != "deployed":
        return None
    endpoint: ModelEndpoint = {
        "id": name,
        "name": name,
        "provider": "modal",
        "url": endpoint_url(config, name),
        "status": "ready",
        "region": "",
        "accelerator": {"kind": "cpu"},
        "scaling": {"minInstances": 0, "maxInstances": 1, "idleTimeoutSeconds": 60},
    }
    if isinstance(created := row.get("created_at"), str) and created:
        endpoint["createdAt"] = created
    return endpoint


def region_multiplier(region: str) -> float:
    return 1.15 if region in ("us", "eu") else 1.75


class ModalModelHosting:
    name = "modal"
    capabilities = MODAL_CAPABILITIES

    def __init__(
        self,
        config: ModalConfig | None = None,
        *,
        runner: ModalRunner = _run_modal,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.api = ModalClient(config, runner=runner)
        self.config = self.api.config
        self._transport = transport
        self._endpoints: dict[str, ModelEndpoint] = {}
        self._private: set[str] = set()

    def _require_credentials(self) -> None:
        if not self.config.token_id or not self.config.token_secret:
            raise RuntimeError(
                "model-hosting (modal): configure MODAL_TOKEN_ID and MODAL_TOKEN_SECRET"
            )

    async def deploy(
        self, spec: ModelEndpointSpec, options: DeployOptions | None = None
    ) -> ModelEndpoint:
        assert_deployable(spec, self.capabilities, self.name)
        self._require_credentials()
        name = spec["name"]
        url = endpoint_url(self.config, name)
        if not url:
            raise RuntimeError("model-hosting (modal): configure MODAL_WORKSPACE")
        private = spec["access"] == "private"
        headers = self._proxy_headers(required=True) if private else {}
        options = options or {}
        log = options.get("log")
        with TemporaryDirectory(prefix="molecule-modal-") as directory:
            path = Path(directory)
            (path / "app.py").write_text(
                app_source(
                    spec,
                    add_python=self.config.add_python,
                    startup_timeout_seconds=self.config.startup_timeout_seconds,
                ),
                encoding="utf-8",
            )
            if log:
                log(f"modal: deploying {name}")
            await self.api.deploy(path, _secret_environment(spec))
        if private:
            self._private.add(name)
        else:
            self._private.discard(name)
        seconds = options.get("timeoutMs", 900_000) / 1000
        healthy = await self._healthy(url + spec["healthPath"], headers, seconds)
        endpoint: ModelEndpoint = {
            "id": name,
            "name": name,
            "provider": self.name,
            "url": url,
            "status": "ready" if healthy else "failed",
            "region": spec["region"],
            "accelerator": spec["accelerator"].copy(),
            "scaling": spec["scaling"].copy(),
        }
        if not healthy:
            endpoint["error"] = f"health path not ready after {seconds:.0f} s"
        elif log:
            log(f"modal: {name} healthy")
        self._endpoints[name] = endpoint
        return endpoint

    async def _healthy(self, url: str, headers: dict[str, str], seconds: float) -> bool:
        deadline = asyncio.get_running_loop().time() + seconds
        interval = max(self.config.poll_interval_ms / 1000, 0.001)
        async with httpx.AsyncClient(
            transport=self._transport, follow_redirects=False
        ) as client:
            while (remaining := deadline - asyncio.get_running_loop().time()) > 0:
                try:
                    async with asyncio.timeout(remaining):
                        result = await client.get(
                            url, headers=headers, timeout=min(10, remaining)
                        )
                except httpx.RequestError:
                    pass
                except TimeoutError:
                    return False
                else:
                    if result.is_success:
                        return True
                if deadline - asyncio.get_running_loop().time() <= interval:
                    break
                await asyncio.sleep(interval)
        return False

    async def list(self) -> list[ModelEndpoint]:
        self._require_credentials()
        endpoints = []
        for row in await self.api.list_apps():
            if endpoint := from_app_row(row, self.config):
                if cached := self._endpoints.get(endpoint["id"]):
                    endpoint["region"] = cached["region"]
                    endpoint["accelerator"] = cached["accelerator"].copy()
                    endpoint["scaling"] = cached["scaling"].copy()
                endpoints.append(endpoint)
        return endpoints

    async def get(self, endpoint_id: str) -> ModelEndpoint | None:
        return next(
            (item for item in await self.list() if item["id"] == endpoint_id), None
        )

    async def scale(self, endpoint_id: str, scaling: EndpointScaling) -> ModelEndpoint:
        if "concurrency" in scaling:
            raise ValueError(
                "model-hosting (modal): redeploy to change per-instance concurrency"
            )
        if (
            not 0 <= scaling["minInstances"] <= scaling["maxInstances"]
            or scaling["maxInstances"] < 1
            or not 2 <= scaling["idleTimeoutSeconds"] <= 1200
        ):
            raise ValueError("model-hosting (modal): invalid autoscaler bounds")
        if (endpoint := await self.get(endpoint_id)) is None:
            raise LookupError(f"model-hosting (modal): no endpoint {endpoint_id}")
        await self.api.update_autoscaler(endpoint_id, MODAL_FUNCTION_NAME, scaling)
        endpoint["scaling"] = scaling.copy()
        self._endpoints[endpoint_id] = endpoint
        return endpoint

    async def remove(self, endpoint_id: str) -> None:
        self._require_credentials()
        await self.api.stop_app(endpoint_id)
        self._private.discard(endpoint_id)
        self._endpoints.pop(endpoint_id, None)

    def _proxy_headers(self, *, required: bool) -> dict[str, str]:
        if self.config.proxy_token_id and self.config.proxy_token_secret:
            return {
                "Modal-Key": self.config.proxy_token_id,
                "Modal-Secret": self.config.proxy_token_secret,
            }
        if required:
            raise RuntimeError(
                "model-hosting (modal): configure MODAL_PROXY_TOKEN_ID and MODAL_PROXY_TOKEN_SECRET"
            )
        return {}

    async def auth_headers(self, endpoint_id: str) -> dict[str, str]:
        if endpoint_id in self._endpoints and endpoint_id not in self._private:
            return {}
        return self._proxy_headers(required=endpoint_id in self._private)

    async def estimate(
        self, spec: ModelEndpointSpec, load: ExpectedLoad
    ) -> CostEstimate:
        source = "modal.com/pricing, verified 2026-09-30"
        basis: list[PriceBasis] = []
        if gpu := gpu_for(spec):
            if not (price := MODAL_GPU_PRICES.get(gpu)):
                raise ValueError(
                    f"model-hosting (modal): no verified list price for GPU {gpu!r}"
                )
            basis.append(
                {
                    "item": f"GPU {gpu}",
                    "unitPrice": price,
                    "unit": "USD/second",
                    "source": source,
                    "verifiedAt": "2026-09-30",
                }
            )
        else:
            cores = spec.get("cpu", 2)
            price = cores * MODAL_CPU_PRICE
            basis.append(
                {
                    "item": f"{cores} CPU core(s)",
                    "unitPrice": MODAL_CPU_PRICE,
                    "unit": "USD/core-second",
                    "source": source,
                    "verifiedAt": "2026-09-30",
                }
            )
        memory = spec.get("memoryMb", 4096) / 1024
        price += memory * MODAL_MEMORY_PRICE
        basis.append(
            {
                "item": f"{memory:g} GiB memory",
                "unitPrice": MODAL_MEMORY_PRICE,
                "unit": "USD/GiB-second",
                "source": source,
                "verifiedAt": "2026-09-30",
            }
        )
        multiplier = region_multiplier(spec["region"])
        basis.append(
            {
                "item": f"region multiplier ({spec['region']})",
                "unitPrice": multiplier,
                "unit": "x",
                "source": source,
                "verifiedAt": "2026-09-30",
            }
        )
        seconds = (
            86_400
            if spec["scaling"]["minInstances"]
            else load["busyMsPerRequest"] / 1000 * load["requestsPerDay"]
        )
        return {
            "currency": "USD",
            "monthly": round(price * multiplier * seconds * 30, 2),
            "basis": basis,
        }
