"""Koyeb application lifecycle and deployment-definition fixtures."""

import json

import httpx
import pytest

from molecule_api.bonds.koyeb_model_hosting import (
    KoyebApiError,
    KoyebModelHosting,
    instance_type_for,
    to_definition,
)
from molecule_api.model_hosting import ModelEndpointSpec

SPEC: ModelEndpointSpec = {
    "name": "test-model",
    "image": "fixture/model:1",
    "port": 8080,
    "healthPath": "/ready",
    "command": ["serve", "--bind", "0.0.0.0"],
    "accelerator": {"kind": "gpu", "minVramGb": 24},
    "region": "eu",
    "scaling": {
        "minInstances": 0,
        "maxInstances": 2,
        "idleTimeoutSeconds": 430,
        "concurrency": 3,
    },
    "access": "private",
    "serverEnforcesAuth": True,
}


def test_koyeb_definition_packages_gpu_health_and_scaling():
    assert instance_type_for(SPEC, "large") == "gpu-nvidia-l4"
    assert (
        instance_type_for({**SPEC, "accelerator": {"kind": "cpu"}}, "large") == "large"
    )
    with pytest.raises(ValueError, match="no GPU"):
        instance_type_for(
            {**SPEC, "accelerator": {"kind": "gpu", "minVramGb": 300}}, "large"
        )
    definition = to_definition(SPEC, "fra", "large")
    assert definition["docker"] == {
        "image": "fixture/model:1",
        "entrypoint": ["serve"],
        "args": ["--bind", "0.0.0.0"],
    }
    assert definition["scalings"] == [
        {
            "min": 0,
            "max": 2,
            "targets": [
                {"sleep_idle_delay": {"value": 430}},
                {"concurrent_requests": {"value": 3}},
            ],
        }
    ]
    assert definition["health_checks"][0]["http"] == {"port": 8080, "path": "/ready"}


async def test_koyeb_service_updates_paging_and_app_deletion():
    app = {
        "id": "fixture-app",
        "name": "test-model",
        "domains": [{"name": "fixture.example.test"}],
    }
    service = {
        "id": "fixture-service",
        "name": "test-model",
        "app_id": "fixture-app",
        "status": "HEALTHY",
        "latest_deployment_id": "fixture-deployment",
    }
    calls = []
    definition = {}
    app_exists = False
    service_exists = False

    async def handler(request):
        nonlocal app_exists, service_exists, definition
        assert request.headers["authorization"] == "Bearer fixture-token"
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        calls.append((request.method, path, body))
        if path == "/v1/apps":
            if request.method == "POST":
                assert body["name"] == app["name"]
                app_exists = True
                return httpx.Response(201, json={"app": app})
            assert request.url.params["name"] == app["name"]
            return httpx.Response(200, json={"apps": [app] if app_exists else []})
        if path == "/v1/apps/fixture-app":
            if request.method == "DELETE":
                app_exists = service_exists = False
                return httpx.Response(204)
            return httpx.Response(200, json={"app": app})
        if path == "/v1/services":
            if request.method == "POST":
                assert body["app_id"] == app["id"]
                definition = body["definition"]
                service_exists = True
                return httpx.Response(201, json={"service": service})
            offset = request.url.params.get("offset")
            if offset == "100":
                return httpx.Response(200, json={"services": [], "has_next": False})
            return httpx.Response(
                200,
                json={
                    "services": [service] if service_exists else [],
                    "has_next": offset == "0",
                },
            )
        if path == "/v1/services/denied":
            return httpx.Response(
                403, json={"message": "fixture-secret", "code": "forbidden"}
            )
        if path == "/v1/services/fixture-service" and service_exists:
            if request.method == "PUT":
                definition = body["definition"]
            return httpx.Response(200, json={"service": service})
        if path == "/v1/deployments/fixture-deployment":
            return httpx.Response(200, json={"deployment": {"definition": definition}})
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = KoyebModelHosting(
            api_token="fixture-token",
            api_base_url="https://fixture.example.test",
            client=client,
            poll_interval_ms=0,
        )
        with pytest.raises(ValueError, match="serverEnforcesAuth"):
            await provider.deploy({**SPEC, "serverEnforcesAuth": False})
        assert not calls
        deployed = await provider.deploy(SPEC)
        assert (
            deployed["status"] == "ready"
            and deployed["url"] == "https://fixture.example.test"
        )
        assert deployed["region"] == "fra"
        assert await provider.auth_headers(deployed["id"]) == {}
        updated = await provider.deploy({**SPEC, "image": "fixture/model:2"})
        assert (
            updated["id"] == deployed["id"]
            and definition["docker"]["image"] == "fixture/model:2"
        )
        assert [endpoint["id"] for endpoint in await provider.list()] == [
            deployed["id"]
        ]
        scaled = await provider.scale(
            deployed["id"], {**SPEC["scaling"], "minInstances": 1}
        )
        assert scaled["scaling"]["minInstances"] == 1
        with pytest.raises(KoyebApiError) as denied:
            await provider.get("denied")
        assert denied.value.status == 403 and denied.value.code == "forbidden"
        assert "fixture-secret" not in str(denied.value)
        await provider.remove(deployed["id"])
        await provider.remove(deployed["id"])
        assert await provider.get(deployed["id"]) is None
