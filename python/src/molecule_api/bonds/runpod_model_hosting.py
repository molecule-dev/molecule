"""RunPod REST and GraphQL Serverless model hosting."""

import asyncio
import json
import math
import os
import re
from collections.abc import Callable, Mapping
from time import monotonic
from typing import Any
from urllib.parse import quote

import httpx

from molecule_api.model_hosting import (
    GPU,
    DeployOptions,
    EndpointScaling,
    ModelEndpoint,
    ModelEndpointSpec,
    ProviderCapabilities,
    assert_deployable,
)

RUNPOD_REST = "https://rest.runpod.io/v1"
RUNPOD_GRAPHQL = "https://api.runpod.io/graphql"
RUNPOD_GPU_POOLS = (
    ("AMPERE_16", 16),
    ("AMPERE_24", 24),
    ("ADA_24", 24),
    ("AMPERE_48", 48),
    ("ADA_48_PRO", 48),
    ("AMPERE_80", 80),
    ("ADA_80_PRO", 80),
)
RUNPOD_CAPABILITIES: ProviderCapabilities = {
    "accelerators": tuple(pool for pool, _ in RUNPOD_GPU_POOLS),
    "regions": ("us", "eu", "US", "CZ", "FR", "GB", "NO", "RO"),
    "scaleToZero": True,
    "idleTimeoutRange": (1, 3600),
    "platformAuth": True,
    "coldStartHint": 'FlashBoot "reduces cold starts" (no number published); retry "no workers available" 3× 5–10 s apart',
}
_GRAPHQL_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


class RunPodApiError(RuntimeError):
    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


def to_graphql_literal(value: object) -> str:
    """Serialize a GraphQL input value with escaped strings and checked field names."""
    if isinstance(value, Mapping):
        fields = []
        for key, item in value.items():
            if not isinstance(key, str) or not _GRAPHQL_NAME.fullmatch(key):
                raise ValueError("Invalid GraphQL input field name")
            fields.append(f"{key}: {to_graphql_literal(item)}")
        return "{ " + ", ".join(fields) + " }"
    if isinstance(value, (tuple, list)):
        return "[" + ", ".join(map(to_graphql_literal, value)) + "]"
    if isinstance(value, float) and not math.isfinite(value):
        return "null"
    return json.dumps(value)


class RunPodClient:
    def __init__(
        self,
        client: httpx.AsyncClient,
        api_key: Callable[[], str],
        rest_base_url: str = RUNPOD_REST,
        graphql_url: str = RUNPOD_GRAPHQL,
    ) -> None:
        self.client = client
        self.api_key = api_key
        self.rest_base_url = rest_base_url.rstrip("/")
        self.graphql_url = graphql_url

    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key()}"}

    async def _rest(
        self, method: str, path: str, body: dict[str, Any] | None = None
    ) -> Any:
        response = await self.client.request(
            method,
            self.rest_base_url + path,
            json=body,
            headers={**self.headers(), "Content-Type": "application/json"},
            follow_redirects=False,
        )
        if response.status_code in {404, 204}:
            return None
        if not response.is_success:
            raise RunPodApiError(
                f"RunPod {method} failed ({response.status_code})", response.status_code
            )
        if not response.content:
            return None
        try:
            return response.json()
        except ValueError:
            raise RunPodApiError(
                "RunPod REST returned non-JSON data", response.status_code
            ) from None

    async def list_templates(self) -> list[dict[str, Any]]:
        return await self._rest("GET", "/templates") or []

    async def create_template(self, template: dict[str, Any]) -> dict[str, Any]:
        value = await self._rest("POST", "/templates", template)
        if not isinstance(value, dict) or not value.get("id"):
            raise RunPodApiError("RunPod did not return a template ID", 502)
        return value

    async def update_template(self, template_id: str, template: dict[str, Any]) -> None:
        await self._rest("PATCH", f"/templates/{quote(template_id, safe='')}", template)

    async def delete_template(self, template_id: str) -> None:
        await self._rest("DELETE", f"/templates/{quote(template_id, safe='')}")

    async def list_endpoints(self) -> list[dict[str, Any]]:
        return await self._rest("GET", "/endpoints") or []

    async def get_endpoint(self, endpoint_id: str) -> dict[str, Any] | None:
        return await self._rest(
            "GET", f"/endpoints/{quote(endpoint_id, safe='')}?includeWorkers=true"
        )

    async def update_endpoint(
        self, endpoint_id: str, spec: dict[str, Any]
    ) -> dict[str, Any] | None:
        return await self._rest(
            "PATCH", f"/endpoints/{quote(endpoint_id, safe='')}", spec
        )

    async def delete_endpoint(self, endpoint_id: str) -> None:
        await self._rest("DELETE", f"/endpoints/{quote(endpoint_id, safe='')}")

    async def create_load_balancing_endpoint(
        self, spec: dict[str, Any]
    ) -> dict[str, Any]:
        arguments = to_graphql_literal({**spec, "type": "LB"})
        query = f"mutation {{ saveEndpoint(input: {arguments}) {{ id name }} }}"
        response = await self.client.post(
            self.graphql_url,
            json={"query": query},
            headers=self.headers(),
            follow_redirects=False,
        )
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        if (
            not response.is_success
            or not isinstance(payload, dict)
            or payload.get("errors")
        ):
            raise RunPodApiError(
                f"RunPod GraphQL setup failed ({response.status_code})",
                response.status_code,
            )
        data = payload.get("data")
        result = data.get("saveEndpoint") if isinstance(data, dict) else None
        if not isinstance(result, dict) or not result.get("id"):
            raise RunPodApiError("RunPod did not return an endpoint ID", 502)
        return result


def gpu_ids_for(spec: ModelEndpointSpec) -> str:
    accelerator = spec["accelerator"]
    if accelerator["kind"] != "gpu":
        raise ValueError("model-hosting (runpod): GPU only here")
    if model := accelerator.get("model"):
        return model
    minimum = accelerator["minVramGb"]
    candidates = [
        (pool, memory) for pool, memory in RUNPOD_GPU_POOLS if memory >= minimum
    ]
    if not candidates:
        raise ValueError(f"model-hosting (runpod): no GPU pool with ≥ {minimum:g} GB")
    smallest = candidates[0][1]
    return ",".join(pool for pool, memory in candidates if memory == smallest)


def to_template(spec: ModelEndpointSpec, disk_gb: int) -> dict[str, Any]:
    port = str(spec["port"])
    body: dict[str, Any] = {
        "name": f"{spec['name']}-template",
        "imageName": spec["image"],
        "isServerless": True,
        "containerDiskInGb": disk_gb,
        "env": {
            **spec.get("env", {}),
            **spec.get("secretEnv", {}),
            "PORT": port,
            "PORT_HEALTH": port,
            "HEALTH_CHECK_PATH": spec["healthPath"],
        },
        "ports": [f"{port}/http"],
    }
    if command := spec.get("command"):
        body["dockerStartCmd"] = command
    return body


class RunPodModelHosting:
    name = "runpod"
    capabilities = RUNPOD_CAPABILITIES

    def __init__(
        self,
        *,
        api_key: str | None = None,
        us_locations: str = "US",
        eu_locations: str = "CZ,FR,GB,NO,RO",
        container_disk_gb: int = 20,
        rest_base_url: str = RUNPOD_REST,
        graphql_url: str = RUNPOD_GRAPHQL,
        endpoint_url_template: str = "https://{id}.api.runpod.ai",
        poll_interval_ms: float = 5000,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.api_key = api_key
        self.us_locations = us_locations
        self.eu_locations = eu_locations
        self.container_disk_gb = container_disk_gb
        self.endpoint_url_template = endpoint_url_template
        self.poll_interval_ms = poll_interval_ms
        self._client = client if client is not None else httpx.AsyncClient(timeout=20)
        self._owns_client = client is None
        self.api = RunPodClient(self._client, self._key, rest_base_url, graphql_url)

    def _key(self) -> str:
        key = self.api_key or os.getenv("RUNPOD_API_KEY")
        if not key:
            raise ValueError("RUNPOD_API_KEY is required for RunPod model hosting")
        return key

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    def _endpoint(
        self, endpoint: dict[str, Any], spec: ModelEndpointSpec | None = None
    ) -> ModelEndpoint:
        pools = endpoint.get("gpuTypeIds") or []
        pool = next(
            ((name, memory) for name, memory in RUNPOD_GPU_POOLS if name in pools), None
        )
        accelerator: GPU = {"kind": "gpu", "minVramGb": pool[1] if pool else 16}
        if pool:
            accelerator["model"] = pool[0]
        result: ModelEndpoint = {
            "id": endpoint["id"],
            "name": endpoint["name"],
            "provider": self.name,
            "url": self.endpoint_url_template.replace("{id}", endpoint["id"], 1),
            "status": "scaled-to-zero" if endpoint.get("workers") == [] else "ready",
            "region": spec["region"]
            if spec
            else ",".join(endpoint.get("dataCenterIds") or []),
            "accelerator": spec["accelerator"] if spec else accelerator,
            "scaling": spec["scaling"]
            if spec
            else {
                "minInstances": endpoint.get("workersMin", 0),
                "maxInstances": endpoint.get("workersMax", 1),
                "idleTimeoutSeconds": endpoint.get("idleTimeout", 5),
            },
        }
        if created := endpoint.get("createdAt"):
            result["createdAt"] = created
        return result

    async def deploy(
        self, spec: ModelEndpointSpec, options: DeployOptions | None = None
    ) -> ModelEndpoint:
        assert_deployable(spec, self.capabilities, self.name)
        gpu_ids = gpu_ids_for(spec)
        options = options or {}
        log = options.get("log")
        template = to_template(spec, self.container_disk_gb)
        previous = next(
            (
                value
                for value in await self.api.list_templates()
                if value.get("name") == template["name"]
            ),
            None,
        )
        if previous:
            template_id = previous["id"]
            await self.api.update_template(template_id, template)
        else:
            template_id = (await self.api.create_template(template))["id"]
        scaling = spec["scaling"]
        payload = {
            "workersMin": scaling["minInstances"],
            "workersMax": scaling["maxInstances"],
            "idleTimeout": scaling["idleTimeoutSeconds"],
            "scalerType": "REQUEST_COUNT",
            "scalerValue": scaling.get("concurrency", 1),
        }
        existing = next(
            (
                value
                for value in await self.api.list_endpoints()
                if value.get("name") == spec["name"]
            ),
            None,
        )
        if log:
            log(
                f"runpod: {'updating' if existing else 'creating'} endpoint {spec['name']}"
            )
        if existing:
            endpoint_id = existing["id"]
            await self.api.update_endpoint(
                endpoint_id, {"templateId": template_id, **payload}
            )
        else:
            locations = {"us": self.us_locations, "eu": self.eu_locations}.get(
                spec["region"], spec["region"]
            )
            endpoint_id = (
                await self.api.create_load_balancing_endpoint(
                    {
                        "name": spec["name"],
                        "templateId": template_id,
                        "gpuIds": gpu_ids,
                        "locations": locations,
                        **payload,
                        "flashBootType": "FLASHBOOT",
                    }
                )
            )["id"]
        endpoint = self._endpoint({"id": endpoint_id, "name": spec["name"]}, spec)
        deadline = monotonic() + options.get("timeoutMs", 1_200_000) / 1000
        last_error = "no health response"
        while (remaining := deadline - monotonic()) > 0:
            try:
                health = await self._client.get(
                    endpoint["url"] + spec["healthPath"],
                    headers=self.api.headers(),
                    timeout=min(remaining, 10),
                    follow_redirects=False,
                )
                if health.is_success:
                    if log:
                        log("runpod: ready")
                    return endpoint
                last_error = f"health {health.status_code}"
            except httpx.HTTPError:
                last_error = "health request failed"
            await asyncio.sleep(
                max(0, min(self.poll_interval_ms / 1000, deadline - monotonic()))
            )
        endpoint["status"] = "failed"
        endpoint["error"] = f"not healthy before the timeout ({last_error})"
        return endpoint

    async def get(self, endpoint_id: str) -> ModelEndpoint | None:
        endpoint = await self.api.get_endpoint(endpoint_id)
        return self._endpoint(endpoint) if endpoint is not None else None

    async def list(self) -> list[ModelEndpoint]:
        return [
            self._endpoint(endpoint) for endpoint in await self.api.list_endpoints()
        ]

    async def scale(self, endpoint_id: str, scaling: EndpointScaling) -> ModelEndpoint:
        update = {
            "workersMin": scaling["minInstances"],
            "workersMax": scaling["maxInstances"],
            "idleTimeout": max(1, min(3600, scaling["idleTimeoutSeconds"])),
        }
        if concurrency := scaling.get("concurrency"):
            update["scalerValue"] = concurrency
        endpoint = await self.api.update_endpoint(endpoint_id, update)
        if endpoint is None:
            raise LookupError(f"model-hosting (runpod): no endpoint {endpoint_id}")
        return self._endpoint(endpoint)

    async def remove(self, endpoint_id: str) -> None:
        endpoint = await self.api.get_endpoint(endpoint_id)
        if endpoint is None:
            return
        await self.api.update_endpoint(endpoint_id, {"workersMin": 0, "workersMax": 0})
        await self.api.delete_endpoint(endpoint_id)
        if template_id := endpoint.get("templateId"):
            await self.api.delete_template(template_id)

    async def auth_headers(self, endpoint_id: str) -> dict[str, str]:
        return {"authorization": f"Bearer {self._key()}"}
