"""Model hosting provider selection and pre-provisioning contract checks."""

import os
from copy import deepcopy
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.docker_model_hosting import (
    DockerApiError,
    DockerModelHosting,
    DockerResponse,
    split_image,
    to_create_body,
)
from molecule_api.model_hosting import (
    BOND_TYPE,
    ModelEndpointSpec,
    ModelHosting,
    ProviderCapabilities,
    assert_deployable,
)

CAPABILITIES: ProviderCapabilities = {
    "accelerators": ("cpu", "nvidia-l4"),
    "regions": ("eu", "us"),
    "scaleToZero": True,
    "idleTimeoutRange": (0, 600),
    "platformAuth": True,
}

SPEC: ModelEndpointSpec = {
    "name": "fixture-model",
    "image": "fixture/model:1",
    "port": 8080,
    "healthPath": "/health",
    "accelerator": {"kind": "cpu"},
    "region": "eu",
    "scaling": {"minInstances": 0, "maxInstances": 4, "idleTimeoutSeconds": 30},
    "access": "private",
}


def test_model_hosting_singleton_and_named_registry_scopes():
    bonds = BondRegistry()
    hosting = ModelHosting(bonds)
    fixture = Mock(name="fixture hosting")
    fallback = Mock(name="alternate hosting")
    assert not hosting.has_provider()
    with pytest.raises(LookupError, match="Model hosting provider not configured"):
        hosting.require_provider()
    bonds.bond(BOND_TYPE, "fixture", fixture)
    assert hosting.has_provider() and hosting.require_provider() is fixture
    bonds.bond(BOND_TYPE, "other", fallback)
    assert hosting.get_provider() is None
    assert hosting.has_provider("fixture") and hosting.has_provider("other")
    hosting.set_provider("other", fallback)
    hosting.set_provider("fixture", fixture)
    assert hosting.get_provider() is fallback
    assert hosting.get_provider_by_name("fixture") is fixture
    assert hosting.get_all_providers() == {"fixture": fixture, "other": fallback}
    hosting.set_provider(fixture)
    assert hosting.require_provider() is fixture
    assert not ModelHosting(BondRegistry()).has_provider()


@pytest.mark.parametrize(
    ("spec_update", "capability_update", "reason"),
    [
        ({"name": "NotValid"}, {}, "lowercase"),
        ({"image": " "}, {}, "image is required"),
        ({"port": 65_536}, {}, "valid port"),
        ({"healthPath": "health"}, {}, "healthPath"),
        (
            {
                "scaling": {
                    "minInstances": -1,
                    "maxInstances": 3,
                    "idleTimeoutSeconds": 4,
                }
            },
            {},
            "minInstances",
        ),
        (
            {
                "scaling": {
                    "minInstances": 2,
                    "maxInstances": 1,
                    "idleTimeoutSeconds": 4,
                }
            },
            {},
            "maxInstances",
        ),
        ({}, {"scaleToZero": False}, "cannot scale to zero"),
        ({}, {"idleTimeoutRange": (0, 10)}, "idleTimeoutSeconds"),
        ({}, {"accelerators": ("nvidia-l4",)}, "no CPU-only instances"),
        ({"accelerator": {"kind": "gpu", "minVramGb": 0}}, {}, "minVramGb"),
        (
            {"accelerator": {"kind": "gpu", "minVramGb": 8}},
            {"accelerators": ("cpu",)},
            "no GPUs",
        ),
        ({}, {"platformAuth": False}, "serverEnforcesAuth"),
    ],
)
def test_model_hosting_rejects_unusable_specs(spec_update, capability_update, reason):
    spec = deepcopy(SPEC)
    spec.update(spec_update)
    capabilities = {**CAPABILITIES, **capability_update}
    with pytest.raises(ValueError, match=reason):
        assert_deployable(spec, capabilities, "fixture")


def test_model_hosting_accepts_private_server_enforced_and_public_specs():
    assert_deployable(SPEC, CAPABILITIES, "fixture")
    no_platform = {**CAPABILITIES, "platformAuth": False}
    assert_deployable({**SPEC, "serverEnforcesAuth": True}, no_platform, "fixture")
    assert_deployable({**SPEC, "access": "public"}, no_platform, "fixture")


async def test_docker_provisioning_body_gpu_and_errors_preserve_secrets():
    assert split_image("registry.example.test:5000/model:fixture") == (
        "registry.example.test:5000/model",
        "fixture",
    )
    assert split_image("model@sha256:fixture") == ("model@sha256:fixture", "")
    spec: ModelEndpointSpec = {
        **SPEC,
        "access": "public",
        "scaling": {**SPEC["scaling"], "minInstances": 1},
        "accelerator": {"kind": "gpu", "minVramGb": 24},
        "secretEnv": {"MODEL_KEY": "fixture-only"},
    }
    configuration = to_create_body(spec, "127.0.0.1", -1)
    assert configuration["HostConfig"]["DeviceRequests"] == [
        {"Driver": "nvidia", "Count": -1, "Capabilities": [["gpu"]]}
    ]
    assert configuration["HostConfig"]["PortBindings"] == {
        "8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": ""}]
    }
    assert "MODEL_KEY" not in configuration["Labels"]
    events = []

    async def mock(method, path, body):
        events.append((method, path))
        if path.startswith("/images/create?"):
            return DockerResponse(200, '{"error":"fixture-only"}\n')
        return DockerResponse(404, "")

    provider = DockerModelHosting(transport=mock)
    with pytest.raises(DockerApiError, match="model image pull") as failure:
        await provider.deploy(spec)
    assert "fixture-only" not in str(failure.value)
    assert [method for method, _ in events] == ["GET", "POST"]


async def test_docker_gpu_payload_matches_original_before_provisioning(
    run_original_provider,
):
    fixtures = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixtures:
        pytest.skip("The original provider dependencies are required")
    spec = {
        **SPEC,
        "image": "registry.example.test:5000/fixture/model:1",
        "cpu": 0.0000000025,
        "memoryMb": 128,
        "command": ["model", "--serve"],
        "accelerator": {"kind": "gpu", "minVramGb": 24},
        "env": {"MODEL_VARIANT": "fixture", "SCOPE": "public"},
        "secretEnv": {"SCOPE": "fixture-only"},
    }
    expected = to_create_body(spec, "127.0.0.1", -1)
    result = await run_original_provider(
        "bonds/model-hosting/docker",
        """
        const {isDeepStrictEqual} = await import('node:util');
        const body = provider.toCreateBody(data.spec, '127.0.0.1', -1);
        const names = [
          data.spec.image, 'registry.example.test:5000/fixture/model',
          'fixture/model@sha256:example',
        ].map(image => provider.splitImage(image));
        process.stdout.write(JSON.stringify({
          matches: isDeepStrictEqual(body, data.expected), names,
        }));
        """,
        {"spec": spec, "expected": expected},
        fixtures=(fixtures,),
    )
    assert result["matches"] and expected["HostConfig"]["NanoCpus"] == 3
    assert result["names"] == [
        {"fromImage": image, "tag": tag}
        for image, tag in (
            split_image(spec["image"]),
            split_image("registry.example.test:5000/fixture/model"),
            split_image("fixture/model@sha256:example"),
        )
    ]


@pytest.fixture
def cpu_model_spec():
    return {
        **SPEC,
        "access": "public",
        "name": f"parity-{uuid4().hex[:14]}",
        "image": "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec",
        "scaling": {**SPEC["scaling"], "minInstances": 1, "maxInstances": 1},
        "command": [
            "sh",
            "-c",
            "mkdir -p /www && printf ready >/www/health && exec httpd -f -p 8080 -h /www",
        ],
    }


async def test_live_docker_model_hosting_cpu_and_container_lifecycle(cpu_model_spec):
    if os.getenv("MOLECULE_TEST_MODEL_DOCKER") != "1":
        pytest.skip("The model hosting Docker lifecycle is opt-in")
    spec = cpu_model_spec
    endpoint_id = f"molecule-model-{spec['name']}"
    provider = DockerModelHosting(public_host="127.0.0.1", poll_interval_ms=100)
    try:
        endpoint = await provider.deploy(spec, {"timeoutMs": 10_000})
        assert endpoint["id"] == endpoint_id and endpoint["status"] == "ready"
        async with httpx.AsyncClient(trust_env=False) as client:
            assert (await client.get(endpoint["url"] + "/health")).text == "ready"
        assert any(item["id"] == endpoint_id for item in await provider.list())
        assert await provider.auth_headers(endpoint_id) == {}
        stopped = await provider.scale(
            endpoint_id, {**spec["scaling"], "minInstances": 0}
        )
        assert stopped["status"] == "scaled-to-zero"
        started = await provider.scale(endpoint_id, spec["scaling"])
        assert started["status"] == "ready"
        updated = await provider.deploy(spec, {"timeoutMs": 10_000})
        assert updated["status"] == "ready"
        await provider.remove(endpoint_id)
        assert await provider.get(endpoint_id) is None
    finally:
        await provider.remove(endpoint_id)
        await provider.aclose()


async def test_live_docker_model_hosting_matches_original(
    cpu_model_spec, run_original_provider
):
    fixtures = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if os.getenv("MOLECULE_TEST_MODEL_DOCKER") != "1" or not fixtures:
        pytest.skip(
            "A local Docker Engine and the original provider dependencies are required"
        )
    socket = os.getenv("DOCKER_SOCKET", "/var/run/docker.sock")
    spec = cpu_model_spec
    endpoint_id = f"molecule-model-{spec['name']}"
    original = await run_original_provider(
        "bonds/model-hosting/docker",
        """
        const subject = provider.createProvider({
          socketPath: data.socket, publicHost: '127.0.0.1', pollIntervalMs: 100,
        });
        const view = ({url, createdAt, ...fields}) => ({
          ...fields, hasUrl: url.startsWith('http://127.0.0.1:'), hasCreatedAt: Boolean(createdAt),
        });
        const result = {};
        try {
          const deployed = await subject.deploy(data.spec, {timeoutMs: 10000});
          result.deploy = view(deployed);
          result.health = await (await fetch(deployed.url + '/health')).text();
          result.list = (await subject.list()).some(endpoint => endpoint.id === data.id);
          result.auth = await subject.authHeaders(data.id);
          result.stop = view(await subject.scale(data.id, {...data.spec.scaling, minInstances: 0}));
          result.start = view(await subject.scale(data.id, data.spec.scaling));
          await subject.remove(data.id);
          await subject.remove(data.id);
          result.removed = await subject.get(data.id) === null;
        } finally {
          await subject.remove(data.id);
        }
        process.stdout.write(JSON.stringify(result));
        """,
        {"socket": socket, "spec": spec, "id": endpoint_id},
        fixtures=(fixtures,),
    )
    subject = DockerModelHosting(
        socket_path=socket, public_host="127.0.0.1", poll_interval_ms=100
    )

    def view(endpoint):
        visible = dict(endpoint)
        visible["hasUrl"] = visible.pop("url").startswith("http://127.0.0.1:")
        visible["hasCreatedAt"] = bool(visible.pop("createdAt", None))
        return visible

    try:
        current = await subject.deploy(spec, {"timeoutMs": 10_000})
        async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
            health = (await client.get(current["url"] + "/health")).text
        listed = any(item["id"] == endpoint_id for item in await subject.list())
        headers = await subject.auth_headers(endpoint_id)
        stopped = await subject.scale(
            endpoint_id, {**spec["scaling"], "minInstances": 0}
        )
        running = await subject.scale(endpoint_id, spec["scaling"])
        await subject.remove(endpoint_id)
        await subject.remove(endpoint_id)
        assert original == {
            "deploy": view(current),
            "health": health,
            "list": listed,
            "auth": headers,
            "stop": view(stopped),
            "start": view(running),
            "removed": await subject.get(endpoint_id) is None,
        }
    finally:
        await subject.remove(endpoint_id)
        await subject.aclose()
