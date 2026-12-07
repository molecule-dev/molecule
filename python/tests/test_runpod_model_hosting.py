"""RunPod Serverless REST, GraphQL, and health-probe contract fixtures."""

import json

import httpx
import pytest

from molecule_api.bonds.runpod_model_hosting import (
    RunPodApiError,
    RunPodModelHosting,
    gpu_ids_for,
    to_graphql_literal,
    to_template,
)
from molecule_api.model_hosting import ModelEndpointSpec

_SPEC: ModelEndpointSpec = {
    "name": "model-fixture",
    "image": "fixture/model:1",
    "port": 8080,
    "healthPath": "/ready",
    "accelerator": {"kind": "gpu", "minVramGb": 24},
    "region": "eu",
    "scaling": {
        "minInstances": 0,
        "maxInstances": 3,
        "idleTimeoutSeconds": 30,
        "concurrency": 4,
    },
    "access": "private",
}


def test_runpod_gpu_selection_and_template_payload():
    assert gpu_ids_for(_SPEC) == "AMPERE_24,ADA_24"
    assert (
        gpu_ids_for({**_SPEC, "accelerator": {"kind": "gpu", "minVramGb": 25}})
        == "AMPERE_48,ADA_48_PRO"
    )
    with pytest.raises(ValueError, match="no GPU pool"):
        gpu_ids_for({**_SPEC, "accelerator": {"kind": "gpu", "minVramGb": 81}})
    assert to_template(_SPEC, 32)["env"] == {
        "PORT": "8080",
        "PORT_HEALTH": "8080",
        "HEALTH_CHECK_PATH": "/ready",
    }
    assert (
        to_graphql_literal({"test": [None, True, 'one "two"']})
        == '{ test: [null, true, "one \\"two\\""] }'
    )
    with pytest.raises(ValueError, match="input field name"):
        to_graphql_literal({"invalid-field": 1})


async def test_runpod_load_balancing_provisioning_and_teardown():
    templates = {}
    endpoints = {}
    interactions = []
    gql_count = 0

    async def handler(request):
        nonlocal gql_count
        assert request.headers["authorization"] == "Bearer fixture-token"
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        interactions.append((request.method, path, body))
        if path == "/graphql":
            query = body["query"]
            assert 'type: "LB"' in query and 'gpuIds: "AMPERE_24,ADA_24"' in query
            assert 'locations: "CZ,FR,GB,NO,RO"' in query and "scalerValue: 4" in query
            gql_count += 1
            endpoints["worker"] = {
                "id": "worker",
                "name": _SPEC["name"],
                "templateId": "template",
                "workersMin": 0,
                "workersMax": 3,
                "gpuTypeIds": ["AMPERE_24"],
                "dataCenterIds": ["CZ"],
                "workers": [{}],
            }
            return httpx.Response(
                200,
                json={
                    "data": {"saveEndpoint": {"id": "worker", "name": _SPEC["name"]}}
                },
            )
        if path == "/worker/ready":
            return httpx.Response(200)
        if path == "/v1/templates" and request.method == "POST":
            assert body["ports"] == ["8080/http"]
            templates["template"] = {**body, "id": "template"}
            return httpx.Response(201, json=templates["template"])
        if path == "/v1/templates":
            return httpx.Response(200, json=list(templates.values()))
        if path == "/v1/endpoints":
            return httpx.Response(200, json=list(endpoints.values()))
        if path == "/v1/endpoints/denied":
            return httpx.Response(403, text="fixture-secret")
        item = path.split("/")[-1]
        values = templates if "/templates/" in path else endpoints
        if item not in values:
            return httpx.Response(404)
        if request.method == "PATCH":
            values[item].update(body)
        if request.method == "DELETE":
            del values[item]
            return httpx.Response(204)
        if request.method == "GET":
            assert request.url.params.get("includeWorkers") == "true"
        return httpx.Response(200, json=values[item])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = RunPodModelHosting(
            api_key="fixture-token",
            rest_base_url="https://fixture.example.test/v1",
            graphql_url="https://fixture.example.test/graphql",
            endpoint_url_template="https://fixture.example.test/{id}",
            poll_interval_ms=0,
            client=client,
        )
        endpoint = await provider.deploy(_SPEC)
        assert endpoint["id"] == "worker" and endpoint["status"] == "ready"
        assert (await provider.list())[0]["accelerator"] == {
            "kind": "gpu",
            "minVramGb": 24,
            "model": "AMPERE_24",
        }
        await provider.deploy({**_SPEC, "image": "fixture/model:2"})
        assert (
            templates["template"]["imageName"] == "fixture/model:2" and gql_count == 1
        )
        assert await provider.auth_headers("worker") == {
            "authorization": "Bearer fixture-token"
        }
        scaled = await provider.scale(
            "worker",
            {**_SPEC["scaling"], "minInstances": 1, "idleTimeoutSeconds": 4000},
        )
        assert (
            scaled["scaling"]["minInstances"] == 1
            and scaled["scaling"]["idleTimeoutSeconds"] == 3600
        )
        with pytest.raises(RunPodApiError, match="failed") as denied:
            await provider.get("denied")
        assert denied.value.status == 403 and "fixture-secret" not in str(denied.value)
        await provider.remove("worker")
        await provider.remove("worker")
        assert await provider.get("worker") is None
        assert not endpoints and not templates
    assert (
        "PATCH",
        "/v1/endpoints/worker",
        {"workersMin": 0, "workersMax": 0},
    ) in interactions
