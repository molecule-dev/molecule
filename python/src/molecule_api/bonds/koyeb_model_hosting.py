"""Koyeb service deployments for containerized model endpoints."""

import asyncio
import os
import re
from collections.abc import Callable, Mapping
from time import monotonic
from typing import Any
from urllib.parse import quote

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

KOYEB_API = "https://app.koyeb.com"
KOYEB_GPUS = (
    ("gpu-nvidia-l4", 24),
    ("gpu-nvidia-a100", 80),
    ("gpu-nvidia-h100", 80),
    ("gpu-nvidia-h200", 141),
)
KOYEB_CAPABILITIES: ProviderCapabilities = {
    "accelerators": ("cpu", *(gpu for gpu, _ in KOYEB_GPUS)),
    "regions": ("us", "eu", "was", "fra", "par", "sin", "tyo", "aws-us-east-1"),
    "scaleToZero": True,
    "idleTimeoutRange": (300, 43_200),
    "platformAuth": False,
    "coldStartHint": 'deep sleep "typically takes 1 to 5 seconds" to wake, plus the model load',
}


class KoyebApiError(RuntimeError):
    def __init__(self, message: str, status: int, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class KoyebClient:
    def __init__(
        self,
        client: httpx.AsyncClient,
        token: Callable[[], str],
        base_url: str = KOYEB_API,
    ) -> None:
        self.client = client
        self.token = token
        self.base_url = base_url.rstrip("/")

    async def _call(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        params: Mapping[str, str | int] | None = None,
    ) -> dict[str, Any]:
        response = await self.client.request(
            method,
            self.base_url + path,
            json=body,
            params=params,
            headers={"Authorization": f"Bearer {self.token()}"},
        )
        if response.status_code in {404, 204}:
            return {}
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        payload = payload if isinstance(payload, dict) else {}
        if not response.is_success:
            code = payload.get("code")
            code = (
                code
                if isinstance(code, str) and re.fullmatch(r"[a-zA-Z0-9_]{1,50}", code)
                else None
            )
            raise KoyebApiError(
                f"Koyeb {method} failed ({response.status_code})",
                response.status_code,
                code,
            )
        return payload

    async def find_app(self, name: str) -> dict[str, Any] | None:
        apps = (await self._call("GET", "/v1/apps", params={"name": name})).get(
            "apps"
        ) or []
        return next((app for app in apps if app.get("name") == name), None)

    async def get_app(self, app_id: str) -> dict[str, Any] | None:
        return (await self._call("GET", f"/v1/apps/{quote(app_id, safe='')}")).get(
            "app"
        )

    async def create_app(self, name: str) -> dict[str, Any]:
        return (await self._call("POST", "/v1/apps", body={"name": name}))["app"]

    async def delete_app(self, app_id: str) -> None:
        await self._call("DELETE", f"/v1/apps/{quote(app_id, safe='')}")

    async def find_service(self, app_id: str, name: str) -> dict[str, Any] | None:
        services = (
            await self._call(
                "GET", "/v1/services", params={"app_id": app_id, "name": name}
            )
        ).get("services") or []
        return next(
            (service for service in services if service.get("name") == name), None
        )

    async def list_services(self) -> list[dict[str, Any]]:
        services: list[dict[str, Any]] = []
        offset = 0
        while True:
            payload = await self._call(
                "GET", "/v1/services", params={"limit": 100, "offset": offset}
            )
            page = payload.get("services") or []
            services.extend(page)
            if not payload.get("has_next") or not page:
                return services
            offset += 100

    async def get_service(self, service_id: str) -> dict[str, Any] | None:
        return (
            await self._call("GET", f"/v1/services/{quote(service_id, safe='')}")
        ).get("service")

    async def create_service(
        self, app_id: str, definition: dict[str, Any]
    ) -> dict[str, Any]:
        return (
            await self._call(
                "POST",
                "/v1/services",
                body={"app_id": app_id, "definition": definition},
            )
        )["service"]

    async def update_service(
        self, service_id: str, definition: dict[str, Any]
    ) -> dict[str, Any]:
        return (
            await self._call(
                "PUT",
                f"/v1/services/{quote(service_id, safe='')}",
                body={"definition": definition},
            )
        )["service"]

    async def get_definition(self, deployment_id: str) -> dict[str, Any] | None:
        response = await self._call(
            "GET", f"/v1/deployments/{quote(deployment_id, safe='')}"
        )
        return (response.get("deployment") or {}).get("definition")


def instance_type_for(spec: ModelEndpointSpec, cpu_type: str) -> str:
    accelerator = spec["accelerator"]
    if accelerator["kind"] == "cpu":
        return cpu_type
    if model := accelerator.get("model"):
        return model
    minimum = accelerator["minVramGb"]
    for gpu, memory in KOYEB_GPUS:
        if memory >= minimum:
            return gpu
    raise ValueError(f"model-hosting (koyeb): no GPU with ≥ {minimum:g} GB")


def _scalings(scaling: EndpointScaling) -> list[dict[str, Any]]:
    targets = []
    if scaling["minInstances"] == 0:
        targets.append({"sleep_idle_delay": {"value": scaling["idleTimeoutSeconds"]}})
    if concurrency := scaling.get("concurrency"):
        targets.append({"concurrent_requests": {"value": concurrency}})
    result: dict[str, Any] = {
        "min": scaling["minInstances"],
        "max": scaling["maxInstances"],
    }
    if targets:
        result["targets"] = targets
    return [result]


def to_definition(
    spec: ModelEndpointSpec, region: str, cpu_type: str
) -> dict[str, Any]:
    port = spec["port"]
    docker: dict[str, Any] = {"image": spec["image"]}
    if command := spec.get("command"):
        docker.update(entrypoint=command[:1], args=command[1:])
    return {
        "name": spec["name"],
        "type": "WEB",
        "docker": docker,
        "env": [
            {"key": key, "value": value}
            for key, value in {
                **spec.get("env", {}),
                **spec.get("secretEnv", {}),
            }.items()
        ],
        "ports": [{"port": port, "protocol": "http"}],
        "routes": [{"port": port, "path": "/"}],
        "regions": [region],
        "instance_types": [{"type": instance_type_for(spec, cpu_type)}],
        "scalings": _scalings(spec["scaling"]),
        "health_checks": [
            {"grace_period": 300, "http": {"port": port, "path": spec["healthPath"]}}
        ],
    }


def status_of(status: str | None) -> EndpointStatus:
    match status:
        case "HEALTHY":
            return "ready"
        case "PAUSED":
            return "scaled-to-zero"
        case "UNHEALTHY":
            return "failed"
        case "DELETING" | "DELETED":
            return "removed"
        case _:
            return "deploying"


class KoyebModelHosting:
    name = "koyeb"
    capabilities = KOYEB_CAPABILITIES

    def __init__(
        self,
        *,
        api_token: str | None = None,
        us_region: str = "was",
        eu_region: str = "fra",
        cpu_instance_type: str = "large",
        api_base_url: str = KOYEB_API,
        poll_interval_ms: float = 5000,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.api_token = api_token
        self.us_region = us_region
        self.eu_region = eu_region
        self.cpu_instance_type = cpu_instance_type
        self.poll_interval_ms = poll_interval_ms
        self._client = client if client is not None else httpx.AsyncClient(timeout=20)
        self._owns_client = client is None
        self.api = KoyebClient(self._client, self._token, api_base_url)

    def _token(self) -> str:
        token = self.api_token or os.getenv("KOYEB_API_TOKEN")
        if not token:
            raise ValueError("KOYEB_API_TOKEN is required for Koyeb model hosting")
        return token

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def _endpoint(
        self,
        service: dict[str, Any],
        region: str = "",
        spec: ModelEndpointSpec | None = None,
        *,
        app: dict[str, Any] | None = None,
    ) -> ModelEndpoint:
        if app is None:
            app = await self.api.get_app(service["app_id"]) or {}
        domain = next(
            (item["name"] for item in app.get("domains") or [] if item.get("name")), ""
        )
        accelerator: Accelerator
        scaling: EndpointScaling
        if spec:
            accelerator, scaling = spec["accelerator"], spec["scaling"]
        else:
            deployment = service.get("latest_deployment_id")
            definition = (
                await self.api.get_definition(deployment) if deployment else None
            )
            definition = definition or {}
            instance: dict[str, Any] = next(
                iter(definition.get("instance_types") or []), {}
            )
            hardware = instance.get("type")
            memory = next(
                (memory for name, memory in KOYEB_GPUS if name == hardware), None
            )
            accelerator = (
                {"kind": "gpu", "minVramGb": memory, "model": hardware}
                if memory is not None and isinstance(hardware, str)
                else {"kind": "cpu"}
            )
            stored: dict[str, Any] = next(iter(definition.get("scalings") or []), {})
            targets = stored.get("targets") or []
            idle = next(
                (
                    item["sleep_idle_delay"].get("value", 300)
                    for item in targets
                    if item.get("sleep_idle_delay")
                ),
                300,
            )
            scaling = {
                "minInstances": stored.get("min", 0),
                "maxInstances": stored.get("max", 1),
                "idleTimeoutSeconds": idle,
            }
            region = next(iter(definition.get("regions") or []), region)
        status = status_of(service.get("status"))
        endpoint: ModelEndpoint = {
            "id": service["id"],
            "name": service["name"],
            "provider": self.name,
            "url": f"https://{domain}" if domain else "",
            "status": status,
            "region": region,
            "accelerator": accelerator,
            "scaling": scaling,
        }
        if created := service.get("created_at"):
            endpoint["createdAt"] = created
        if status == "failed" and service.get("messages"):
            endpoint["error"] = "Koyeb reported an unhealthy model service."
        return endpoint

    async def deploy(
        self, spec: ModelEndpointSpec, options: DeployOptions | None = None
    ) -> ModelEndpoint:
        assert_deployable(spec, self.capabilities, self.name)
        region = {"us": self.us_region, "eu": self.eu_region}.get(
            spec["region"], spec["region"]
        )
        definition = to_definition(spec, region, self.cpu_instance_type)
        name = spec["name"]
        app = await self.api.find_app(name) or await self.api.create_app(name)
        existing = await self.api.find_service(app["id"], name)
        options = options or {}
        log = options.get("log")
        if log:
            log(f"koyeb: {'updating' if existing else 'creating'} {name} in {region}")
        service = (
            await self.api.update_service(existing["id"], definition)
            if existing
            else await self.api.create_service(app["id"], definition)
        )
        deadline = monotonic() + options.get("timeoutMs", 900_000) / 1000
        while True:
            current = await self.api.get_service(service["id"]) or service
            status = status_of(current.get("status"))
            remaining = deadline - monotonic()
            if status in {"ready", "failed"} or remaining <= 0:
                endpoint = await self._endpoint(current, region, spec)
                if endpoint["status"] == "deploying":
                    endpoint["status"] = "failed"
                    endpoint["error"] = "not healthy before the timeout"
                if log:
                    log(f"koyeb: {endpoint['status']}")
                return endpoint
            await asyncio.sleep(min(remaining, self.poll_interval_ms / 1000))

    async def get(self, endpoint_id: str) -> ModelEndpoint | None:
        service = await self.api.get_service(endpoint_id)
        return await self._endpoint(service) if service else None

    async def list(self) -> list[ModelEndpoint]:
        endpoints = []
        for service in await self.api.list_services():
            app = await self.api.get_app(service["app_id"])
            if app and app.get("name") == service["name"]:
                endpoints.append(await self._endpoint(service, app=app))
        return endpoints

    async def scale(self, endpoint_id: str, scaling: EndpointScaling) -> ModelEndpoint:
        service = await self.api.get_service(endpoint_id)
        deployment = service.get("latest_deployment_id") if service else None
        definition = await self.api.get_definition(deployment) if deployment else None
        if not definition:
            raise LookupError(f"model-hosting (koyeb): no endpoint {endpoint_id}")
        updated = await self.api.update_service(
            endpoint_id, {**definition, "scalings": _scalings(scaling)}
        )
        return await self._endpoint(
            updated, next(iter(definition.get("regions") or []), "")
        )

    async def remove(self, endpoint_id: str) -> None:
        service = await self.api.get_service(endpoint_id)
        if service:
            await self.api.delete_app(service["app_id"])

    async def auth_headers(self, endpoint_id: str) -> dict[str, str]:
        return {}
