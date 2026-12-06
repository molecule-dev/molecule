"""Registry-backed authorization, role management, and permission contracts."""

from collections.abc import Mapping, Sequence
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "permissions"


class PermissionInput(TypedDict):
    action: str
    resource: str
    id: NotRequired[str]
    conditions: NotRequired[Mapping[str, object]]


class Permission(TypedDict):
    id: str
    action: str
    resource: str
    conditions: NotRequired[Mapping[str, object]]


class CreateRole(TypedDict):
    name: str
    permissions: Sequence[PermissionInput]
    description: NotRequired[str]


class Role(TypedDict):
    id: str
    name: str
    permissions: list[Permission]
    description: NotRequired[str]
    scope: NotRequired[str]


@runtime_checkable
class PermissionsProvider(Protocol):
    async def can(
        self,
        subject: str,
        action: str,
        resource: str,
        context: Mapping[str, object] | None = None,
    ) -> bool: ...
    async def assign(
        self, subject: str, role: str, scope: str | None = None
    ) -> None: ...
    async def revoke(
        self, subject: str, role: str, scope: str | None = None
    ) -> None: ...
    async def get_roles(self, subject: str) -> list[Role]: ...
    async def create_role(self, role: CreateRole) -> Role: ...
    async def delete_role(self, role_id: str) -> None: ...
    async def get_permissions(self, role: str) -> list[Permission]: ...
    async def add_permission(self, role: str, permission: PermissionInput) -> None: ...
    async def remove_permission(self, role: str, permission_id: str) -> None: ...


class Permissions:
    """Delegate permissions checks and mutations to the active application's provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: PermissionsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> PermissionsProvider:
        return self.bonds.require(BOND_TYPE, as_type=PermissionsProvider)

    async def can(
        self,
        subject: str,
        action: str,
        resource: str,
        context: Mapping[str, object] | None = None,
    ) -> bool:
        return await self.get_provider().can(subject, action, resource, context)

    async def assign(self, subject: str, role: str, scope: str | None = None) -> None:
        await self.get_provider().assign(subject, role, scope)

    async def revoke(self, subject: str, role: str, scope: str | None = None) -> None:
        await self.get_provider().revoke(subject, role, scope)

    async def get_roles(self, subject: str) -> list[Role]:
        return await self.get_provider().get_roles(subject)

    async def create_role(self, role: CreateRole) -> Role:
        return await self.get_provider().create_role(role)

    async def delete_role(self, role_id: str) -> None:
        await self.get_provider().delete_role(role_id)

    async def get_permissions(self, role: str) -> list[Permission]:
        return await self.get_provider().get_permissions(role)

    async def add_permission(self, role: str, permission: PermissionInput) -> None:
        await self.get_provider().add_permission(role, permission)

    async def remove_permission(self, role: str, permission_id: str) -> None:
        await self.get_provider().remove_permission(role, permission_id)
