"""Google Cloud Run Admin API v2 for model endpoint hosting."""

import asyncio
import json
import os
import re
from collections.abc import Callable, Mapping
from time import monotonic, time
from typing import Any, Literal, NotRequired, TypedDict, cast

import httpx
import jwt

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

CLOUD_RUN_API = "https://run.googleapis.com"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform"
CLOUD_RUN_GPU_REGIONS = (
    "asia-southeast1",
    "asia-south1",
    "europe-west1",
    "europe-west4",
    "us-central1",
    "us-east4",
)
MANAGED_LABEL = "molecule-model-hosting"
CLOUD_RUN_CAPABILITIES: ProviderCapabilities = {
    "accelerators": ("cpu", "nvidia-l4"),
    "regions": ("us", "eu", *CLOUD_RUN_GPU_REGIONS),
    "scaleToZero": True,
    "idleTimeoutRange": (0, 86_400),
    "platformAuth": True,
    "coldStartHint": 'L4 instances "start in approximately 5 seconds", plus the model load',
}
_RESOURCE_SEGMENT = re.compile(r"[a-zA-Z0-9._-]+")


class ServiceAccountKey(TypedDict):
    client_email: str
    private_key: str
    private_key_id: NotRequired[str]


class CloudRunApiError(RuntimeError):
    def __init__(self, message: str, status: int, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


def parse_service_account_key(raw: str | None) -> ServiceAccountKey:
    if not raw:
        raise ValueError(
            "GOOGLE_SERVICE_ACCOUNT_JSON is required for Cloud Run model hosting"
        )
    try:
        data = json.loads(raw)
    except ValueError:
        raise ValueError(
            "GOOGLE_SERVICE_ACCOUNT_JSON must contain the JSON key file contents"
        ) from None
    if not isinstance(data, dict) or any(
        not isinstance(data.get(field), str) or not data[field]
        for field in ("client_email", "private_key")
    ):
        raise ValueError(
            "GOOGLE_SERVICE_ACCOUNT_JSON is missing client_email or private_key"
        )
    result: ServiceAccountKey = {
        "client_email": data["client_email"],
        "private_key": data["private_key"],
    }
    if isinstance(data.get("private_key_id"), str) and data["private_key_id"]:
        result["private_key_id"] = data["private_key_id"]
    return result


def sign_service_account_jwt(
    key: ServiceAccountKey,
    claims: Mapping[str, str],
    token_url: str,
    *,
    now: int | None = None,
) -> str:
    issued = int(time()) if now is None else now
    payload = {
        "iss": key["client_email"],
        "aud": token_url,
        "iat": issued,
        "exp": issued + 3600,
        **claims,
    }
    kid = key.get("private_key_id")
    try:
        return jwt.encode(
            payload,
            key["private_key"],
            algorithm="RS256",
            headers={"kid": kid} if kid else None,
        )
    except (ValueError, jwt.PyJWTError):
        raise ValueError("Cloud Run service account signing failed") from None


def _object(response: httpx.Response) -> dict[str, Any]:
    try:
        value = response.json()
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


class GoogleTokenSource:
    def __init__(
        self,
        client: httpx.AsyncClient,
        key: Callable[[], ServiceAccountKey],
        token_url: str = GOOGLE_TOKEN_URL,
    ) -> None:
        self.client = client
        self.key = key
        self.token_url = token_url
        self._cache: dict[tuple[str, str], tuple[str, float]] = {}
        self._lock = asyncio.Lock()

    async def _token(
        self, claim: str, value: str, field: Literal["access_token", "id_token"]
    ) -> str:
        async with self._lock:
            cache_key = (claim, value)
            hit = self._cache.get(cache_key)
            if hit and hit[1] > monotonic() + 60:
                return hit[0]
            assertion = sign_service_account_jwt(
                self.key(), {claim: value}, self.token_url
            )
            response = await self.client.post(
                self.token_url,
                data={
                    "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                    "assertion": assertion,
                },
                follow_redirects=False,
            )
            body = _object(response)
            token = body.get(field)
            if not response.is_success or not isinstance(token, str) or not token:
                raise CloudRunApiError(
                    f"Google token exchange failed ({response.status_code})",
                    response.status_code,
                )
            expires = body.get("expires_in")
            lifetime = float(expires) if isinstance(expires, (int, float)) else 3300
            self._cache[cache_key] = (token, monotonic() + lifetime)
            return token

    async def access_token(self) -> str:
        return await self._token("scope", CLOUD_PLATFORM_SCOPE, "access_token")

    async def id_token(self, audience: str) -> str:
        return await self._token("target_audience", audience, "id_token")


class CloudRunClient:
    def __init__(
        self,
        client: httpx.AsyncClient,
        tokens: GoogleTokenSource,
        api_base_url: str = CLOUD_RUN_API,
    ) -> None:
        self.client = client
        self.tokens = tokens
        self.api_base_url = api_base_url.rstrip("/")

    async def _call(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        params: Mapping[str, str] | None = None,
    ) -> dict[str, Any] | None:
        if not all(
            _RESOURCE_SEGMENT.fullmatch(segment) and segment not in {".", ".."}
            for segment in path.split("/")
        ):
            raise ValueError("Invalid Cloud Run resource path")
        response = await self.client.request(
            method,
            f"{self.api_base_url}/v2/{path}",
            params=params,
            json=body,
            headers={
                "Authorization": f"Bearer {await self.tokens.access_token()}",
                "Content-Type": "application/json",
            },
            follow_redirects=False,
        )
        if response.status_code == 404:
            return None
        data = _object(response)
        if not response.is_success:
            source = data.get("error")
            code = source.get("status") if isinstance(source, dict) else None
            code = (
                code
                if isinstance(code, str) and re.fullmatch(r"[A-Z_]{1,60}", code)
                else None
            )
            raise CloudRunApiError(
                f"Cloud Run {method} failed ({response.status_code})",
                response.status_code,
                code,
            )
        return data

    async def get_service(self, name: str) -> dict[str, Any] | None:
        return await self._call("GET", name)

    async def list_services(self, parent: str) -> list[dict[str, Any]]:
        services: list[dict[str, Any]] = []
        token = ""
        seen = set()
        while True:
            page = (
                await self._call(
                    "GET",
                    f"{parent}/services",
                    params={"pageToken": token} if token else None,
                )
                or {}
            )
            services.extend(page.get("services") or [])
            next_token = page.get("nextPageToken")
            if not next_token:
                return services
            if not isinstance(next_token, str) or next_token in seen:
                raise CloudRunApiError(
                    "Cloud Run service pagination returned an invalid continuation", 502
                )
            token = next_token
            seen.add(token)

    async def create_service(
        self, parent: str, service_id: str, service: dict[str, Any]
    ) -> None:
        await self._call(
            "POST", f"{parent}/services", body=service, params={"serviceId": service_id}
        )

    async def update_service(self, name: str, service: dict[str, Any]) -> None:
        await self._call("PATCH", name, body=service)

    async def delete_service(self, name: str) -> None:
        await self._call("DELETE", name)


def _scaling(scaling: EndpointScaling) -> dict[str, int]:
    return {
        "minInstanceCount": scaling["minInstances"],
        "maxInstanceCount": scaling["maxInstances"],
    }


def to_run_service(
    spec: ModelEndpointSpec, runtime_service_account: str | None = None
) -> dict[str, Any]:
    hardware = spec["accelerator"]
    gpu = hardware["kind"] == "gpu"
    cpu = max(spec.get("cpu", 4 if gpu else 2), 4 if gpu else 1)
    memory = max(spec.get("memoryMb", 16_384 if gpu else 4096), 16_384 if gpu else 512)
    environment = [
        {"name": key, "value": value}
        for values in (spec.get("env", {}), spec.get("secretEnv", {}))
        for key, value in values.items()
    ]
    limits = {"cpu": f"{cpu:g}", "memory": f"{memory}Mi"}
    if gpu:
        limits["nvidia.com/gpu"] = "1"
    container: dict[str, Any] = {
        "image": spec["image"],
        "ports": [{"containerPort": spec["port"]}],
        "resources": {"limits": limits, "cpuIdle": not gpu, "startupCpuBoost": True},
        "startupProbe": {
            "httpGet": {"path": spec["healthPath"], "port": spec["port"]},
            "periodSeconds": 10,
            "timeoutSeconds": 5,
            "failureThreshold": 60,
        },
    }
    if environment:
        container["env"] = environment
    if command := spec.get("command"):
        container.update(command=command[:1], args=command[1:])
    template: dict[str, Any] = {
        "containers": [container],
        "scaling": _scaling(spec["scaling"]),
    }
    if concurrency := spec["scaling"].get("concurrency"):
        template["maxInstanceRequestConcurrency"] = concurrency
    if hardware["kind"] == "gpu":
        template["nodeSelector"] = {"accelerator": hardware.get("model") or "nvidia-l4"}
        template["gpuZonalRedundancyDisabled"] = True
    if runtime_service_account:
        template["serviceAccount"] = runtime_service_account
    return {
        "labels": {"managed-by": MANAGED_LABEL},
        "ingress": "INGRESS_TRAFFIC_ALL",
        "invokerIamDisabled": spec["access"] == "public",
        "template": template,
    }


def from_run_service(service: dict[str, Any]) -> ModelEndpoint:
    name = service.get("name") or ""
    segments = name.split("/")
    terminal = service.get("terminalCondition") or {}
    status: EndpointStatus = "deploying"
    if terminal.get("state") == "CONDITION_FAILED":
        status = "failed"
    elif (
        not service.get("reconciling")
        and terminal.get("state") == "CONDITION_SUCCEEDED"
    ):
        status = "ready"
    template = service.get("template") or {}
    container: dict[str, Any] = next(iter(template.get("containers") or []), {})
    limits = (container.get("resources") or {}).get("limits") or {}
    hardware = (template.get("nodeSelector") or {}).get("accelerator")
    accelerator: Accelerator = (
        {"kind": "gpu", "minVramGb": 24, "model": hardware}
        if limits.get("nvidia.com/gpu") and hardware
        else {"kind": "cpu"}
    )
    declared = template.get("scaling") or {}
    scaling: EndpointScaling = {
        "minInstances": declared.get("minInstanceCount", 0),
        "maxInstances": declared.get("maxInstanceCount", 1),
        "idleTimeoutSeconds": 0,
    }
    if concurrency := template.get("maxInstanceRequestConcurrency"):
        scaling["concurrency"] = concurrency
    result: ModelEndpoint = {
        "id": name,
        "name": segments[-1],
        "provider": "cloud-run",
        "url": service.get("uri") or "",
        "status": status,
        "region": segments[3] if len(segments) > 3 else "",
        "accelerator": accelerator,
        "scaling": scaling,
    }
    if created := service.get("createTime"):
        result["createdAt"] = created
    if status == "failed" and terminal.get("message"):
        result["error"] = "Cloud Run reported a failed deployment."
    return result


class CloudRunModelHosting:
    name = "cloud-run"
    capabilities = CLOUD_RUN_CAPABILITIES

    def __init__(
        self,
        *,
        project_id: str | None = None,
        service_account_json: str | None = None,
        us_region: str = "us-central1",
        eu_region: str = "europe-west4",
        runtime_service_account: str | None = None,
        api_base_url: str = CLOUD_RUN_API,
        token_url: str = GOOGLE_TOKEN_URL,
        poll_interval_ms: float = 5000,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.project_id = project_id
        self.service_account_json = service_account_json
        self.us_region = us_region
        self.eu_region = eu_region
        self.runtime_service_account = runtime_service_account
        self.poll_interval_ms = poll_interval_ms
        self._client = client if client is not None else httpx.AsyncClient(timeout=20)
        self._owns_client = client is None
        self.tokens = GoogleTokenSource(self._client, self._account, token_url)
        self.api = CloudRunClient(self._client, self.tokens, api_base_url)

    def _account(self) -> ServiceAccountKey:
        return parse_service_account_key(
            self.service_account_json or os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON")
        )

    def _project(self) -> str:
        project = self.project_id or os.getenv("GOOGLE_CLOUD_PROJECT")
        if not project:
            raise ValueError(
                "GOOGLE_CLOUD_PROJECT is required for Cloud Run model hosting"
            )
        return project

    def _region(self, region: str) -> str:
        return {"us": self.us_region, "eu": self.eu_region}.get(region, region)

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def deploy(
        self, spec: ModelEndpointSpec, options: DeployOptions | None = None
    ) -> ModelEndpoint:
        assert_deployable(spec, self.capabilities, self.name)
        region = self._region(spec["region"])
        if spec["accelerator"]["kind"] == "gpu" and region not in CLOUD_RUN_GPU_REGIONS:
            raise ValueError(
                f"model-hosting (cloud-run): region {region} has no L4 GPUs"
            )
        parent = f"projects/{self._project()}/locations/{region}"
        name = f"{parent}/services/{spec['name']}"
        options = options or {}
        body = to_run_service(spec, self.runtime_service_account)
        existing = await self.api.get_service(name)
        if log := options.get("log"):
            log(f"cloud-run: {'updating' if existing else 'creating'} {name}")
        if existing is not None:
            await self.api.update_service(name, body)
        else:
            await self.api.create_service(parent, spec["name"], body)
        timeout = options.get("timeoutMs", 900_000) / 1000
        deadline = monotonic() + timeout
        endpoint = from_run_service({"name": name})
        while (remaining := deadline - monotonic()) > 0:
            service = await self.api.get_service(name)
            if service is not None:
                endpoint = from_run_service(service)
                endpoint["accelerator"] = spec["accelerator"]
                if endpoint["status"] != "deploying":
                    if log:
                        log(f"cloud-run: {endpoint['status']}")
                    return endpoint
            await asyncio.sleep(max(0, min(self.poll_interval_ms / 1000, remaining)))
        endpoint["status"] = "failed"
        endpoint["error"] = f"not ready after {round(timeout)} s"
        return endpoint

    async def get(self, endpoint_id: str) -> ModelEndpoint | None:
        service = await self.api.get_service(endpoint_id)
        return from_run_service(service) if service is not None else None

    async def list(self) -> list[ModelEndpoint]:
        result: list[ModelEndpoint] = []
        for region in dict.fromkeys((self.us_region, self.eu_region)):
            services = await self.api.list_services(
                f"projects/{self._project()}/locations/{region}"
            )
            result.extend(
                from_run_service(service)
                for service in services
                if (service.get("labels") or {}).get("managed-by") == MANAGED_LABEL
            )
        return result

    async def scale(self, endpoint_id: str, scaling: EndpointScaling) -> ModelEndpoint:
        service = await self.api.get_service(endpoint_id)
        if service is None:
            raise LookupError(f"model-hosting (cloud-run): no endpoint {endpoint_id}")
        template = {**(service.get("template") or {}), "scaling": _scaling(scaling)}
        if concurrency := scaling.get("concurrency"):
            template["maxInstanceRequestConcurrency"] = concurrency
        await self.api.update_service(endpoint_id, {**service, "template": template})
        return await self.get(endpoint_id) or from_run_service(
            {**service, "template": template}
        )

    async def remove(self, endpoint_id: str) -> None:
        await self.api.delete_service(endpoint_id)

    async def auth_headers(self, endpoint_id: str) -> dict[str, str]:
        service = await self.api.get_service(endpoint_id)
        if not service or not service.get("uri"):
            raise LookupError(f"model-hosting (cloud-run): no endpoint {endpoint_id}")
        if service.get("invokerIamDisabled"):
            return {}
        audience = cast(str, service["uri"])
        return {"authorization": f"Bearer {await self.tokens.id_token(audience)}"}
