"""In-memory RBAC and attribute rules with explicit assignment scopes."""

from collections.abc import Mapping

from molecule_api.bonds.permission_roles import (
    RoleCatalog,
    copy_permissions,
    new_permission,
)
from molecule_api.permissions import CreateRole, Permission, PermissionInput, Role


def _equal(left: object, right: object) -> bool:
    if type(left) in (int, float) and type(right) in (int, float):
        return left == right
    if isinstance(left, (list, dict)) or isinstance(right, (list, dict)):
        return left is right
    return type(left) is type(right) and left == right


class CustomPermissions:
    """Grant an action when a role, resource, scope, and every condition match."""

    def __init__(self, *, wildcards: bool = True) -> None:
        self._wildcards = wildcards
        self._roles = RoleCatalog()
        self._assignments: dict[str, dict[tuple[str, str | None], None]] = {}

    def _matches(self, value: str, pattern: str) -> bool:
        return value == pattern or (self._wildcards and pattern == "*")

    def _grants(
        self,
        permission: Permission,
        action: str,
        resource: str,
        context: Mapping[str, object],
    ) -> bool:
        return (
            self._matches(action, permission["action"])
            and self._matches(resource, permission["resource"])
            and all(
                key in context and _equal(context[key], value)
                for key, value in permission.get("conditions", {}).items()
            )
        )

    async def can(
        self,
        subject: str,
        action: str,
        resource: str,
        context: Mapping[str, object] | None = None,
    ) -> bool:
        context = context or {}
        for role, scope in self._assignments.get(subject, {}):
            if scope is not None and context.get("scope") != scope:
                continue
            record = self._roles.find(role)
            if record is not None and any(
                self._grants(permission, action, resource, context)
                for permission in record["permissions"]
            ):
                return True
        return False

    async def assign(self, subject: str, role: str, scope: str | None = None) -> None:
        self._assignments.setdefault(subject, {})[role, scope] = None

    async def revoke(self, subject: str, role: str, scope: str | None = None) -> None:
        assigned = self._assignments.get(subject, {})
        assigned.pop((role, scope), None)
        if not assigned:
            self._assignments.pop(subject, None)

    async def get_roles(self, subject: str) -> list[Role]:
        return [
            self._roles.snapshot(name, scope)
            for name, scope in self._assignments.get(subject, {})
        ]

    async def create_role(self, role: CreateRole) -> Role:
        return self._roles.create(
            role, [new_permission(permission) for permission in role["permissions"]]
        )

    async def delete_role(self, role_id: str) -> None:
        record = self._roles.roles.pop(role_id, None)
        if record is None:
            return
        for subject in tuple(self._assignments):
            for name, scope in tuple(self._assignments[subject]):
                if name == record["name"]:
                    await self.revoke(subject, name, scope)

    async def get_permissions(self, role: str) -> list[Permission]:
        record = self._roles.find(role)
        return copy_permissions(record["permissions"]) if record is not None else []

    async def add_permission(self, role: str, permission: PermissionInput) -> None:
        if (record := self._roles.find(role)) is not None:
            record["permissions"].append(new_permission(permission))

    async def remove_permission(self, role: str, permission_id: str) -> None:
        if (record := self._roles.find(role)) is not None:
            record["permissions"] = [
                permission
                for permission in record["permissions"]
                if permission["id"] != permission_id
            ]
