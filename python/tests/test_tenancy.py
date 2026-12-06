"""Verify app tenant registries and secure request-scoped resolution."""

import asyncio
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import FastAPI
from starlette.responses import StreamingResponse

from molecule_api.bond import BondRegistry
from molecule_api.bonds.schema_tenancy import SchemaTenancy
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.multi_tenancy import Tenancy
from molecule_api.project import from_environment


async def test_tenant_registry_and_nested_scopes_are_app_local():
    provider = SchemaTenancy()
    tenancy = Tenancy(BondRegistry())
    assert not tenancy.has_provider()
    with pytest.raises(LookupError, match="multi-tenancy"):
        tenancy.get_tenant()
    tenancy.set_provider(provider)
    assert (
        tenancy.has_provider()
        and tenancy.get_provider() is provider
        and tenancy.get_tenant() is None
    )
    with pytest.raises(RuntimeError, match="tenant middleware"):
        tenancy.set_tenant("outside")
    first = await tenancy.create_tenant({"name": "first", "metadata": {"plan": "demo"}})
    second = await tenancy.create_tenant({"name": "second"})
    assert first.id != second.id and UUID(first.id).hex == first.id
    assert first.status == "active" and first.metadata == {"plan": "demo"}
    assert first.created_at == first.updated_at and first.created_at.tzinfo is not None
    assert await tenancy.list_tenants() == [first, second]
    with provider.run_with_tenant(first.id):
        await asyncio.sleep(0)
        assert tenancy.get_tenant() == first.id and SchemaTenancy().get_tenant() is None
        with provider.run_with_tenant(first.id):
            tenancy.set_tenant(second.id)
            assert tenancy.get_tenant() == second.id
            await tenancy.delete_tenant(second.id)
            assert tenancy.get_tenant() is None
        assert tenancy.get_tenant() == first.id
    assert tenancy.get_tenant() is None and await tenancy.list_tenants() == [first]
    with pytest.raises(LookupError, match="Tenant not found"):
        await tenancy.delete_tenant(second.id)


async def test_tenant_middleware_authorizes_members_and_isolates_streams(caplog):
    member_a, member_b, invalid = uuid4().hex, uuid4().hex, uuid4().hex
    requester_ids = {}
    authorization_error = uuid4().hex

    async def resolve(request):
        await asyncio.sleep(0)
        credential = request.headers.get("authorization")
        if credential == invalid:
            raise RuntimeError(authorization_error)
        return requester_ids.get(credential)

    provider = SchemaTenancy(
        tenant_header="X-Workspace", resolve_authorized_tenant_ids=resolve
    )
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"multi-tenancy": provider}
    )
    tenancy = Tenancy(app.state.bonds)
    app.add_middleware(tenancy.get_tenant_middleware())
    first = await tenancy.create_tenant({"name": "first"})
    second = await tenancy.create_tenant({"name": "second"})
    ghost = uuid4().hex
    requester_ids[member_a] = [first.id, ghost]
    requester_ids[member_b] = second.id
    arrived = set()
    barrier = asyncio.Event()

    @app.get("/scope")
    async def scoped():
        async def generate():
            current = tenancy.get_tenant()
            arrived.add(current)
            if len(arrived) == 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), timeout=1)
            yield (current + "\n").encode()
            await asyncio.sleep(0)
            yield (tenancy.get_tenant() + "\n").encode()

        return StreamingResponse(generate())

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        first_result, second_result = await asyncio.gather(
            client.get(
                "/scope", headers={"X-Workspace": first.id, "Authorization": member_a}
            ),
            client.get(
                "/scope", headers={"x-workspace": second.id, "Authorization": member_b}
            ),
        )
        assert first_result.text.splitlines() == [first.id, first.id]
        assert second_result.text.splitlines() == [second.id, second.id]
        denied = await client.get(
            "/scope", headers={"X-Workspace": second.id, "Authorization": member_a}
        )
        missing = await client.get("/scope")
        nonexistent = await client.get(
            "/scope", headers={"X-Workspace": ghost, "Authorization": member_a}
        )
        failed = await client.get(
            "/scope", headers={"X-Workspace": first.id, "Authorization": invalid}
        )
        second.status = "suspended"
        unavailable = await client.get(
            "/scope", headers={"X-Workspace": second.id, "Authorization": member_b}
        )
    assert denied.status_code == 403 and missing.status_code == 400
    assert nonexistent.status_code == 404 and unavailable.status_code == 403
    assert failed.status_code == 500 and failed.json() == {
        "error": "Internal server error."
    }
    assert tenancy.get_tenant() is None
    leaked = authorization_error in caplog.text
    assert not leaked


@pytest.mark.parametrize("allow_header", [False, True])
async def test_tenant_default_and_explicit_upstream_authorization(allow_header):
    provider = SchemaTenancy(
        default_tenant_id="deployment-default",
        allow_unauthorized_tenant_header=allow_header,
    )
    app = FastAPI()
    app.add_middleware(provider.get_tenant_middleware())
    tenant = await provider.create_tenant({"name": "tenant"})

    @app.get("/")
    async def scoped():
        return {"tenant": provider.get_tenant()}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        default = await client.get("/")
        selected = await client.get("/", headers={"x-tenant-id": tenant.id})
    assert default.json() == {"tenant": "deployment-default"}
    if allow_header:
        assert selected.json() == {"tenant": tenant.id}
    else:
        assert (
            selected.status_code == 403
            and "no tenant authorization" in selected.json()["error"]
        )
