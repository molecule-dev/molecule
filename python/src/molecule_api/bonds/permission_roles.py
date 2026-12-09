"""Role metadata shared by the custom and Casbin permission providers."""

from collections.abc import Sequence
from itertools import count
from uuid import uuid4

from molecule_api.permissions import CreateRole, Permission, PermissionInput, Role


def new_permission(item: PermissionInput | Permission) -> Permission:
    permission: Permission = {
        "id": item.get("id") or f"perm-{uuid4().hex}",
        "action": item["action"],
        "resource": item["resource"],
    }
    if "conditions" in item:
        permission["conditions"] = dict(item["conditions"])
    return permission


def copy_permissions(items: Sequence[Permission]) -> list[Permission]:
    return [new_permission(item) for item in items]


class RoleCatalog:
    """Manage stable role IDs and associated permission metadata."""

    def __init__(self) -> None:
        self.roles: dict[str, Role] = {}
        self._counter = count(1)

    def find(self, name: str) -> Role | None:
        return next(
            (role for role in self.roles.values() if role["name"] == name), None
        )

    def create(self, item: CreateRole, permissions: list[Permission]) -> Role:
        role: Role = {
            "id": f"role-{next(self._counter)}",
            "name": item["name"],
            "permissions": permissions,
        }
        if "description" in item:
            role["description"] = item["description"]
        self.roles[role["id"]] = role
        return self.snapshot(role["name"], record=role)

    def snapshot(
        self, name: str, scope: str | None = None, *, record: Role | None = None
    ) -> Role:
        record = record if record is not None else self.find(name)
        role: Role = (
            {**record, "permissions": copy_permissions(record["permissions"])}
            if record is not None
            else {"id": name, "name": name, "permissions": []}
        )
        if scope is not None:
            role["scope"] = scope
        return role
