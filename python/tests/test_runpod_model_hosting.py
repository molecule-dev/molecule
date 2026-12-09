"""RunPod Serverless REST, GraphQL, and health-probe contract fixtures."""

import json
import os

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


async def test_runpod_load_balancing_provisioning_and_teardown(
    run_original_provider, provider_http_fixture
):
    templates = {}
    endpoints = {}
    interactions = []
    gql_count = 0
    health_attempts = 0

    async def handler(request):
        nonlocal gql_count, health_attempts
        assert request.headers["authorization"] == "Bearer fixture-token"
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        interactions.append((request.method, path, request.url.query.decode(), body))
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
            health_attempts += 1
            if health_attempts == 1:
                return httpx.Response(302, headers={"location": "/redirected"})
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

    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    async with (
        provider_http_fixture(handler) as origin,
        httpx.AsyncClient(trust_env=False, follow_redirects=True) as client,
    ):
        original = None
        if fixture:
            original = await run_original_provider(
                "bonds/model-hosting/runpod",
                """
                const engine = provider.createProvider({apiKey:'fixture-token',
                  restBaseUrl:data.origin+'/v1',graphqlUrl:data.origin+'/graphql',
                  endpointUrlTemplate:data.origin+'/{id}',pollIntervalMs:0});
                const deployed = await engine.deploy(data.spec);
                const listed = await engine.list();
                const updated = await engine.deploy({...data.spec,image:'fixture/model:2'});
                const headers = await engine.authHeaders('worker');
                const scaled = await engine.scale('worker',
                  {...data.spec.scaling,minInstances:1,idleTimeoutSeconds:4000});
                let denied;
                try { await engine.get('denied'); }
                catch (error) { denied={status:error.status,message:error.message}; }
                await engine.remove('worker');
                await engine.remove('worker');
                const removed = await engine.get('worker');
                process.stdout.write(JSON.stringify({deployed,listed,updated,headers,scaled,denied,removed}));
                """,
                {"spec": _SPEC, "origin": origin},
                fixtures=(fixture,),
            )
            assert not endpoints and not templates
        reference_calls, interactions = interactions, []
        gql_count = health_attempts = 0
        provider = RunPodModelHosting(
            api_key="fixture-token",
            rest_base_url=origin + "/v1",
            graphql_url=origin + "/graphql",
            endpoint_url_template=origin + "/{id}",
            poll_interval_ms=0,
            client=client,
        )
        endpoint = await provider.deploy(_SPEC)
        assert endpoint["id"] == "worker" and endpoint["status"] == "ready"
        listed = await provider.list()
        assert listed[0]["accelerator"] == {
            "kind": "gpu",
            "minVramGb": 24,
            "model": "AMPERE_24",
        }
        updated = await provider.deploy({**_SPEC, "image": "fixture/model:2"})
        assert (
            templates["template"]["imageName"] == "fixture/model:2" and gql_count == 1
        )
        headers = await provider.auth_headers("worker")
        assert headers == {"authorization": "Bearer fixture-token"}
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
        removed = await provider.get("worker")
        assert removed is None
        assert not endpoints and not templates
        if original is not None:
            assert interactions == reference_calls
            assert original == {
                "deployed": endpoint,
                "listed": listed,
                "updated": updated,
                "headers": headers,
                "scaled": scaled,
                "denied": {"status": denied.value.status, "message": str(denied.value)},
                "removed": removed,
            }
    assert health_attempts == 3 and all(
        call[1] != "/redirected" for call in interactions
    )
    assert (
        "PATCH",
        "/v1/endpoints/worker",
        "",
        {"workersMin": 0, "workersMax": 0},
    ) in interactions
