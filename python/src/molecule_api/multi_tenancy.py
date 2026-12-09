"""Application-scoped tenant registry and request context contracts."""

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol, Required, TypedDict, runtime_checkable

from starlette.types import ASGIApp

from molecule_api.bond import BondRegistry

BOND_TYPE = "multi-tenancy"
type TenantStatus = Literal["active", "suspended", "pending", "deleted"]
type TenantMiddleware = Callable[[ASGIApp], ASGIApp]


class CreateTenant(TypedDict, total=False):
    name: Required[str]
    metadata: Mapping[str, object]


@dataclass
class Tenant:
    id: str
    name: str
    status: TenantStatus
    created_at: datetime
    updated_at: datetime
    metadata: Mapping[str, object] | None = None


@runtime_checkable
class TenancyProvider(Protocol):
    def set_tenant(self, tenant_id: str) -> None: ...
    def get_tenant(self) -> str | None: ...
    async def create_tenant(self, tenant: CreateTenant) -> Tenant: ...
    async def delete_tenant(self, tenant_id: str) -> None: ...
    async def list_tenants(self) -> list[Tenant]: ...
    def get_tenant_middleware(self) -> TenantMiddleware: ...


class Tenancy:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: TenancyProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> TenancyProvider:
        return self.bonds.require(BOND_TYPE, as_type=TenancyProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def set_tenant(self, tenant_id: str) -> None:
        self.get_provider().set_tenant(tenant_id)

    def get_tenant(self) -> str | None:
        return self.get_provider().get_tenant()

    async def create_tenant(self, tenant: CreateTenant) -> Tenant:
        return await self.get_provider().create_tenant(tenant)

    async def delete_tenant(self, tenant_id: str) -> None:
        await self.get_provider().delete_tenant(tenant_id)

    async def list_tenants(self) -> list[Tenant]:
        return await self.get_provider().list_tenants()

    def get_tenant_middleware(self) -> TenantMiddleware:
        return self.get_provider().get_tenant_middleware()
