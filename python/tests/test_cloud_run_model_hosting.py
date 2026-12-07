"""Cloud Run model deployment and access against an Admin API fixture."""

import json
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

_TOKEN_URL = "https://fixture.example.test/token"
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


async def test_cloud_run_signed_tokens_upsert_scaling_pagination_and_removal():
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
                assertion, key.public_key(), algorithms=["RS256"], audience=_TOKEN_URL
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
        calls.append((request.method, path))
        if request.method == "POST" and path.endswith("/services"):
            name = f"{path}/{request.url.params['serviceId']}"
            state[name] = {
                **json.loads(request.content),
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
            state[path].update(json.loads(request.content))
            return httpx.Response(200, json={"done": True})
        if request.method == "DELETE":
            state.pop(path)
            return httpx.Response(200, json={"done": True})
        return httpx.Response(200, json=state[path])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        provider = CloudRunModelHosting(
            project_id="demo",
            service_account_json=credentials,
            token_url=_TOKEN_URL,
            client=client,
            poll_interval_ms=0,
        )
        endpoint = await provider.deploy(_SPEC)
        assert endpoint["id"] == _SERVICE and endpoint["status"] == "ready"
        assert state[_SERVICE]["labels"] == {"managed-by": MANAGED_LABEL}
        assert await provider.auth_headers(_SERVICE) == {
            "authorization": "Bearer fixture-id"
        }
        assert await provider.auth_headers(_SERVICE) == {
            "authorization": "Bearer fixture-id"
        }
        assert token_requests == ["access", "id"]
        scaled = await provider.scale(_SERVICE, {**_SPEC["scaling"], "minInstances": 1})
        assert scaled["scaling"]["minInstances"] == 1
        await provider.deploy({**_SPEC, "access": "public"})
        assert await provider.auth_headers(_SERVICE) == {}
        assert [model["id"] for model in await provider.list()] == [_SERVICE]
        with pytest.raises(CloudRunApiError, match="failed") as denied:
            await provider.get(_SERVICE + "-forbidden")
        assert denied.value.status == 403 and denied.value.code == "PERMISSION_DENIED"
        assert "fixture-secret" not in str(denied.value)
        await provider.remove(_SERVICE)
        await provider.remove(_SERVICE)
        assert await provider.get(_SERVICE) is None
    assert ("POST", _SERVICE.rsplit("/", 1)[0]) in calls
    assert ("PATCH", _SERVICE) in calls
