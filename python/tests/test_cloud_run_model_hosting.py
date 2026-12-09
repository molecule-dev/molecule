"""Cloud Run model deployment and access against an Admin API fixture."""

import json
import os
from urllib.parse import parse_qs

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from molecule_api.bonds.cloud_run_model_hosting import (
    CLOUD_PLATFORM_SCOPE,
    MANAGED_LABEL,
    CloudRunApiError,
    CloudRunModelHosting,
    parse_service_account_key,
    to_run_service,
)
from molecule_api.model_hosting import ModelEndpointSpec

_SERVICE = "projects/demo/locations/us-central1/services/model-fixture"
_URI = "https://model-fixture.example.test"

_SPEC: ModelEndpointSpec = {
    "name": "model-fixture",
    "image": "fixture/model:1",
    "port": 8000,
    "healthPath": "/ready",
    "command": ["model-server", "--port", "8000"],
    "env": {"LANG": "en"},
    "accelerator": {"kind": "gpu", "minVramGb": 24},
    "region": "us",
    "scaling": {
        "minInstances": 0,
        "maxInstances": 2,
        "idleTimeoutSeconds": 30,
        "concurrency": 4,
    },
    "access": "private",
}


def test_cloud_run_gpu_and_authentication_policy():
    service = to_run_service(_SPEC, "runtime@example.test")
    container = service["template"]["containers"][0]
    assert container["resources"]["limits"] == {
        "cpu": "4",
        "memory": "16384Mi",
        "nvidia.com/gpu": "1",
    }
    assert not container["resources"]["cpuIdle"]
    assert container["startupProbe"]["httpGet"] == {"path": "/ready", "port": 8000}
    assert container["command"] == ["model-server"] and container["args"] == [
        "--port",
        "8000",
    ]
    assert service["template"]["nodeSelector"] == {"accelerator": "nvidia-l4"}
    assert service["template"]["serviceAccount"] == "runtime@example.test"
    assert not service["invokerIamDisabled"]
    assert to_run_service({**_SPEC, "access": "public"})["invokerIamDisabled"]
    with pytest.raises(ValueError, match="GOOGLE_SERVICE_ACCOUNT_JSON"):
        parse_service_account_key("invalid fixture")


async def test_cloud_run_signed_tokens_upsert_scaling_pagination_and_removal(
    run_original_provider, provider_http_fixture
):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    credentials = json.dumps(
        {
            "client_email": "fixture@example.test",
            "private_key": private,
            "private_key_id": "fixture-key",
        }
    )
    state = {}
    token_requests = []
    calls = []

    async def handler(request):
        if request.url.path == "/token":
            form = parse_qs(request.content.decode())
            assert form["grant_type"] == ["urn:ietf:params:oauth:grant-type:jwt-bearer"]
            assertion = form["assertion"][0]
            assert jwt.get_unverified_header(assertion)["kid"] == "fixture-key"
            claims = jwt.decode(
                assertion, key.public_key(), algorithms=["RS256"], audience=token_url
            )
            assert (
                claims["iss"] == "fixture@example.test"
                and claims["exp"] - claims["iat"] == 3600
            )
            if "target_audience" in claims:
                assert claims["target_audience"] == _URI
                token_requests.append("id")
                return httpx.Response(
                    200, json={"id_token": "fixture-id", "expires_in": 3600}
                )
            assert claims["scope"] == CLOUD_PLATFORM_SCOPE
            token_requests.append("access")
            return httpx.Response(
                200, json={"access_token": "fixture-access", "expires_in": 3600}
            )

        assert request.headers["authorization"] == "Bearer fixture-access"
        path = request.url.path.removeprefix("/v2/")
        body = json.loads(request.content) if request.content else None
        calls.append((request.method, path, dict(request.url.params), body))
        if request.method == "POST" and path.endswith("/services"):
            name = f"{path}/{request.url.params['serviceId']}"
            state[name] = {
                **body,
                "name": name,
                "uri": _URI,
                "createTime": "2026-12-07T00:00:00Z",
                "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
            }
            return httpx.Response(200, json={"done": True})
        if path.endswith("/services"):
            if "europe-west4" in path:
                return httpx.Response(200, json={"services": []})
            if request.url.params.get("pageToken") == "page2":
                return httpx.Response(200, json={"services": list(state.values())})
            unrelated = {"name": f"{path}/manual", "labels": {"managed-by": "other"}}
            return httpx.Response(
                200, json={"services": [unrelated], "nextPageToken": "page2"}
            )
        if path == _SERVICE + "-forbidden":
            return httpx.Response(
                403,
                json={
                    "error": {
                        "status": "PERMISSION_DENIED",
                        "message": "fixture-secret",
                    }
                },
            )
        if path not in state:
            return httpx.Response(404)
        if request.method == "PATCH":
            state[path].update(body)
            return httpx.Response(200, json={"done": True})
        if request.method == "DELETE":
            state.pop(path)
            return httpx.Response(200, json={"done": True})
        return httpx.Response(200, json=state[path])

    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    async with (
        provider_http_fixture(handler) as origin,
        httpx.AsyncClient(trust_env=False, follow_redirects=True) as client,
    ):
        token_url = origin + "/token"
        original = None
        if fixture:
            original = await run_original_provider(
                "bonds/model-hosting/cloud-run",
                """
                const engine = provider.createProvider({projectId:'demo',
                  serviceAccountJson:data.credentials,apiBaseUrl:data.origin,
                  tokenUrl:data.origin+'/token',pollIntervalMs:0});
                const endpoint = await engine.deploy(data.spec);
                const privateHeaders = await engine.authHeaders(data.service);
                const cached = await engine.authHeaders(data.service);
                const scaled = await engine.scale(data.service,{...data.spec.scaling,minInstances:1});
                const publicEndpoint = await engine.deploy({...data.spec,access:'public'});
                const publicHeaders = await engine.authHeaders(data.service);
                const listed = await engine.list();
                let denied;
                try { await engine.get(data.service+'-forbidden'); }
                catch (error) { denied={status:error.status,code:error.code,message:error.message}; }
                await engine.remove(data.service);
                await engine.remove(data.service);
                const removed = await engine.get(data.service);
                process.stdout.write(JSON.stringify({endpoint,privateHeaders,cached,scaled,publicEndpoint,publicHeaders,listed,denied,removed}));
                """,
                {
                    "spec": _SPEC,
                    "origin": origin,
                    "credentials": credentials,
                    "service": _SERVICE,
                },
                fixtures=(fixture,),
            )
            assert not state
            assert token_requests == ["access", "id"]
        reference_calls, calls = calls, []
        token_requests.clear()
        provider = CloudRunModelHosting(
            project_id="demo",
            service_account_json=credentials,
            api_base_url=origin,
            token_url=token_url,
            client=client,
            poll_interval_ms=0,
        )
        endpoint = await provider.deploy(_SPEC)
        assert endpoint["id"] == _SERVICE and endpoint["status"] == "ready"
        assert state[_SERVICE]["labels"] == {"managed-by": MANAGED_LABEL}
        private_headers = await provider.auth_headers(_SERVICE)
        cached = await provider.auth_headers(_SERVICE)
        assert private_headers == cached == {"authorization": "Bearer fixture-id"}
        assert token_requests == ["access", "id"]
        scaled = await provider.scale(_SERVICE, {**_SPEC["scaling"], "minInstances": 1})
        assert scaled["scaling"]["minInstances"] == 1
        public_endpoint = await provider.deploy({**_SPEC, "access": "public"})
        public_headers = await provider.auth_headers(_SERVICE)
        assert public_headers == {}
        listed = await provider.list()
        assert [model["id"] for model in listed] == [_SERVICE]
        with pytest.raises(CloudRunApiError, match="failed") as denied:
            await provider.get(_SERVICE + "-forbidden")
        assert denied.value.status == 403 and denied.value.code == "PERMISSION_DENIED"
        assert "fixture-secret" not in str(denied.value)
        await provider.remove(_SERVICE)
        await provider.remove(_SERVICE)
        removed = await provider.get(_SERVICE)
        assert removed is None
        if original is not None:
            assert reference_calls == calls
            assert original == {
                "endpoint": endpoint,
                "privateHeaders": private_headers,
                "cached": cached,
                "scaled": scaled,
                "publicEndpoint": public_endpoint,
                "publicHeaders": public_headers,
                "listed": listed,
                "denied": {
                    "status": denied.value.status,
                    "code": denied.value.code,
                    "message": str(denied.value),
                },
                "removed": removed,
            }
    assert any(call[:2] == ("POST", _SERVICE.rsplit("/", 1)[0]) for call in calls)
    assert any(call[:2] == ("PATCH", _SERVICE) for call in calls)
