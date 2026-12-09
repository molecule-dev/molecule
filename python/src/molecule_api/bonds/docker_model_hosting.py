"""Run model endpoints on a configured Docker Engine."""

import asyncio
import json
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from math import floor
from time import monotonic
from typing import Any, Literal
from urllib.parse import quote, urlencode

import httpx

from molecule_api.model_hosting import (
    Accelerator,
    DeployOptions,
    EndpointScaling,
    EndpointStatus,
    ModelEndpoint,
    ModelEndpointSpec,
    ProviderCapabilities,
    assert_deployable,
)

MANAGED_LABEL = "molecule-model-hosting"
CONTAINER_PREFIX = "molecule-model-"
DOCKER_CAPABILITIES: ProviderCapabilities = {
    "accelerators": ("cpu", "nvidia"),
    "regions": ("local", "us", "eu"),
    "scaleToZero": False,
    "idleTimeoutRange": (0, 86_400),
    "platformAuth": False,
    "coldStartHint": "no cold start while running; image pull + model load on deploy",
}
_PREFIX = "molecule.model-hosting."


@dataclass(frozen=True)
class DockerResponse:
    status: int
    body: str


type DockerTransport = Callable[
    [str, str, dict[str, object] | None], Awaitable[DockerResponse]
]


class DockerApiError(RuntimeError):
    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


def split_image(image: str) -> tuple[str, str]:
    if "@" in image:
        return image, ""
    if image.rfind(":") > image.rfind("/"):
        repository, _, tag = image.rpartition(":")
        return repository, tag
    return image, "latest"


def to_create_body(
    spec: ModelEndpointSpec, bind_address: str, gpus: int
) -> dict[str, object]:
    port = f"{spec['port']}/tcp"
    host_config: dict[str, object] = {
        "PortBindings": {port: [{"HostIp": bind_address, "HostPort": ""}]},
        "RestartPolicy": {"Name": "unless-stopped"},
    }
    if cpu := spec.get("cpu"):
        host_config["NanoCpus"] = floor(cpu * 1e9 + 0.5)
    if memory := spec.get("memoryMb"):
        host_config["Memory"] = memory * 1024 * 1024
    if spec["accelerator"]["kind"] == "gpu":
        host_config["DeviceRequests"] = [
            {"Driver": "nvidia", "Count": gpus, "Capabilities": [["gpu"]]}
        ]
    body: dict[str, object] = {
        "Image": spec["image"],
        "Env": [
            f"{key}={value}"
            for key, value in {
                **spec.get("env", {}),
                **spec.get("secretEnv", {}),
            }.items()
        ],
        "ExposedPorts": {port: {}},
        "Labels": {
            "managed-by": MANAGED_LABEL,
            f"{_PREFIX}name": spec["name"],
            f"{_PREFIX}health-path": spec["healthPath"],
            f"{_PREFIX}port": str(spec["port"]),
        },
        "HostConfig": host_config,
    }
    if command := spec.get("command"):
        body["Cmd"] = command
    return body


def _engine_data(
    response: DockerResponse, method: str, path: str, *, raw: bool = False
) -> Any:
    if response.status == 404:
        return None
    if response.status >= 400:
        # Engine failures can include request data. Keep human-readable progress secret-free.
        raise DockerApiError(
            f"Docker {method} {path.split('?', 1)[0]} failed ({response.status})",
            response.status,
        )
    if not response.body:
        return None
    if raw:
        return response.body
    try:
        return json.loads(response.body)
    except ValueError:
        return response.body


async def docker_call(
    transport: DockerTransport,
    method: str,
    path: str,
    body: dict[str, object] | None = None,
    *,
    format: Literal["text"] | None = None,
) -> Any:
    """Send an Engine request and decode JSON or return the requested raw stream."""
    return _engine_data(
        await transport(method, path, body), method, path, raw=format == "text"
    )


class SocketTransport:
    def __init__(self, socket_path: str, api_version: str) -> None:
        self._client = httpx.AsyncClient(
            base_url="http://docker",
            transport=httpx.AsyncHTTPTransport(uds=socket_path, trust_env=False),
            trust_env=False,
            timeout=httpx.Timeout(900, connect=5),
        )
        self._api_version = api_version

    async def __call__(
        self, method: str, path: str, body: dict[str, object] | None
    ) -> DockerResponse:
        response = await self._client.request(
            method, f"/{self._api_version}{path}", json=body
        )
        return DockerResponse(response.status_code, response.text)

    async def aclose(self) -> None:
        await self._client.aclose()


def socket_transport(socket_path: str, api_version: str = "v1.47") -> SocketTransport:
    return SocketTransport(socket_path, api_version)


class DockerModelHosting:
    name = "docker"
    capabilities = DOCKER_CAPABILITIES

    def __init__(
        self,
        *,
        socket_path: str | None = None,
        api_version: str = "v1.47",
        public_host: str | None = None,
        bind_address: str = "127.0.0.1",
        gpus: int | Literal["all"] = 1,
        transport: DockerTransport | None = None,
        poll_interval_ms: float = 2000,
    ) -> None:
        self.public_host = (
            public_host or os.getenv("MODEL_HOST_PUBLIC_HOST") or "localhost"
        )
        self.bind_address = bind_address
        self.gpus = -1 if gpus == "all" else gpus
        self.poll_interval_ms = poll_interval_ms
        self._engine = None
        if transport is None:
            self._engine = socket_transport(
                socket_path or os.getenv("DOCKER_SOCKET") or "/var/run/docker.sock",
                api_version,
            )
            transport = self._engine
        self._transport = transport

    async def aclose(self) -> None:
        if self._engine is not None:
            await self._engine.aclose()

    async def _call(
        self,
        method: str,
        path: str,
        body: dict[str, object] | None = None,
        *,
        raw: bool = False,
    ) -> Any:
        return await docker_call(
            self._transport, method, path, body, format="text" if raw else None
        )

    async def _inspect(self, endpoint_id: str) -> dict[str, Any] | None:
        return await self._call(
            "GET", f"/containers/{quote(endpoint_id, safe='')}/json"
        )

    @staticmethod
    def _managed(container: dict[str, Any]) -> bool:
        return (container.get("Config", {}).get("Labels") or {}).get(
            "managed-by"
        ) == MANAGED_LABEL

    def _endpoint(
        self, container: dict[str, Any], spec: ModelEndpointSpec | None = None
    ) -> ModelEndpoint:
        labels = container.get("Config", {}).get("Labels") or {}
        port = spec["port"] if spec else labels.get(f"{_PREFIX}port", "")
        ports = container.get("NetworkSettings", {}).get("Ports") or {}
        host_port = next(
            (
                binding.get("HostPort")
                for binding in ports.get(f"{port}/tcp") or []
                if binding.get("HostPort")
            ),
            None,
        )
        state = container.get("State") or {}
        status: EndpointStatus
        match state.get("Status"):
            case "running":
                status = "ready"
            case "exited" if not state.get("Error"):
                status = "scaled-to-zero"
            case "created" | "restarting":
                status = "deploying"
            case _:
                status = "failed"
        accelerator: Accelerator
        if spec:
            accelerator = spec["accelerator"]
        elif container.get("HostConfig", {}).get("DeviceRequests"):
            accelerator = {"kind": "gpu", "minVramGb": 1}
        else:
            accelerator = {"kind": "cpu"}
        host = (
            f"[{self.public_host}]"
            if ":" in self.public_host and not self.public_host.startswith("[")
            else self.public_host
        )
        result: ModelEndpoint = {
            "id": (container.get("Name") or "").removeprefix("/") or container["Id"],
            "name": labels.get(f"{_PREFIX}name") or (spec["name"] if spec else ""),
            "provider": self.name,
            "url": f"http://{host}:{host_port}" if host_port else "",
            "status": status,
            "region": spec["region"] if spec else "local",
            "accelerator": accelerator,
            "scaling": spec["scaling"]
            if spec
            else {
                "minInstances": int(status == "ready"),
                "maxInstances": 1,
                "idleTimeoutSeconds": 0,
            },
        }
        if created_at := container.get("Created"):
            result["createdAt"] = created_at
        if status == "failed" and state.get("Error"):
            result["error"] = "Docker could not run the model container."
        return result

    async def deploy(
        self, spec: ModelEndpointSpec, options: DeployOptions | None = None
    ) -> ModelEndpoint:
        assert_deployable(spec, self.capabilities, self.name)
        options = options or {}
        log = options.get("log")
        name = f"{CONTAINER_PREFIX}{spec['name']}"
        existing = await self._inspect(name)
        if existing and not self._managed(existing):
            raise ValueError(
                f"model-hosting (docker): {name} is already used by another container"
            )
        repository, tag = split_image(spec["image"])
        pull_params = {"fromImage": repository}
        if tag:
            pull_params["tag"] = tag
        if log:
            log(f"docker: pulling the configured image for {name}")
        stream = await self._call(
            "POST", f"/images/create?{urlencode(pull_params)}", raw=True
        )
        for line in (stream or "").splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict) and (
                event.get("error") or event.get("errorDetail")
            ):
                raise DockerApiError(
                    "Docker did not complete the model image pull", 500
                )
        if existing:
            await self._call(
                "DELETE", f"/containers/{quote(existing['Id'], safe='')}?force=true"
            )
        await self._call(
            "POST",
            f"/containers/create?name={name}",
            to_create_body(spec, self.bind_address, self.gpus),
        )
        await self._call("POST", f"/containers/{name}/start")
        if log:
            log(f"docker: started {name}")
        deadline = monotonic() + options.get("timeoutMs", 900_000) / 1000
        async with httpx.AsyncClient(trust_env=False) as health:
            while True:
                inspect = await self._inspect(name)
                if inspect is None:
                    endpoint = self._endpoint({"Id": name, "Name": name}, spec)
                    endpoint["error"] = "container vanished"
                    return endpoint
                endpoint = self._endpoint(inspect, spec)
                if endpoint["status"] == "failed":
                    return endpoint
                remaining = deadline - monotonic()
                if endpoint["url"] and remaining > 0:
                    try:
                        response = await health.get(
                            endpoint["url"] + spec["healthPath"],
                            timeout=min(remaining, 5),
                        )
                        if response.is_success:
                            return endpoint
                    except httpx.HTTPError:
                        pass
                remaining = deadline - monotonic()
                if remaining <= 0:
                    endpoint["status"] = "failed"
                    endpoint["error"] = "not healthy before the timeout"
                    return endpoint
                await asyncio.sleep(min(remaining, self.poll_interval_ms / 1000))

    async def get(self, endpoint_id: str) -> ModelEndpoint | None:
        container = await self._inspect(endpoint_id)
        return (
            self._endpoint(container)
            if container and self._managed(container)
            else None
        )

    async def list(self) -> list[ModelEndpoint]:
        query = urlencode(
            {
                "all": "true",
                "filters": json.dumps({"label": [f"managed-by={MANAGED_LABEL}"]}),
            }
        )
        rows = await self._call("GET", f"/containers/json?{query}") or []
        endpoints = []
        for row in rows:
            names = row.get("Names") or []
            if (
                names
                and (endpoint := await self.get(names[0].removeprefix("/"))) is not None
            ):
                endpoints.append(endpoint)
        return endpoints

    async def scale(self, endpoint_id: str, scaling: EndpointScaling) -> ModelEndpoint:
        container = await self._inspect(endpoint_id)
        if container is None or not self._managed(container):
            raise LookupError(f"model-hosting (docker): no endpoint {endpoint_id}")
        operation = "start" if scaling["minInstances"] > 0 else "stop"
        await self._call(
            "POST", f"/containers/{quote(container['Id'], safe='')}/{operation}"
        )
        endpoint = await self.get(endpoint_id)
        if endpoint is None:
            raise LookupError(f"model-hosting (docker): no endpoint {endpoint_id}")
        return endpoint

    async def remove(self, endpoint_id: str) -> None:
        if (container := await self._inspect(endpoint_id)) and self._managed(container):
            await self._call(
                "DELETE", f"/containers/{quote(container['Id'], safe='')}?force=true"
            )

    async def auth_headers(self, endpoint_id: str) -> dict[str, str]:
        return {}
