"""Casbin-backed role enforcement with prevalidated permission mutations."""

from collections.abc import Callable, Mapping
from os import PathLike, fspath

import casbin
from casbin.persist import Adapter
from casbin.persist.adapters import FileAdapter

from molecule_api.bonds.permission_roles import (
    RoleCatalog,
    copy_permissions,
    new_permission,
)
from molecule_api.permissions import CreateRole, Permission, PermissionInput, Role

_DEFAULT_MODEL = """
[request_definition]
r = sub, act, obj
[policy_definition]
p = sub, act, obj
[role_definition]
g = _, _
[policy_effect]
e = some(where (p.eft == allow))
[matchers]
m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
"""


def _validate_permission(item: PermissionInput) -> None:
    if item.get("conditions"):
        raise ValueError(
            "Casbin cannot enforce ABAC conditions. Use the custom permissions provider."
        )


def _validate_scope(scope: str | None) -> None:
    if scope is not None:
        raise ValueError(
            "Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider."
        )


class CasbinPermissions:
    """Enforce role policies with Casbin's Python engine and optional policy adapter."""

    def __init__(
        self,
        *,
        model_path: str | PathLike[str] | None = None,
        model_text: str | None = None,
        policy_path: str | PathLike[str] | None = None,
        adapter: Adapter | None = None,
    ) -> None:
        self._model_path = model_path
        self._model_text = model_text
        self._policy = (
            adapter
            if adapter is not None
            else fspath(policy_path)
            if policy_path
            else None
        )
        self._client: casbin.Enforcer | None = None
        self._roles = RoleCatalog()

    def _enforcer(self) -> casbin.Enforcer:
        if self._client is None:
            model = casbin.Model()
            if self._model_text is None and self._model_path is not None:
                model.load_model(fspath(self._model_path))
            else:
                model.load_model_from_text(
                    self._model_text if self._model_text is not None else _DEFAULT_MODEL
                )
            adapter = (
                FileAdapter(self._policy)
                if isinstance(self._policy, str)
                else self._policy
            )
            self._client = casbin.Enforcer(model, adapter, enable_log=False)
            if isinstance(self._policy, str):
                self._client.enable_auto_save(False)
        return self._client

    def _write(self, operation: Callable[[], bool]) -> None:
        try:
            if not operation():
                raise RuntimeError("The Casbin adapter did not save its policy change.")
        except Exception:
            # PyCasbin can mutate the in-memory model before an adapter fails.
            self._client = None
            raise

    async def can(
        self,
        subject: str,
        action: str,
        resource: str,
        context: Mapping[str, object] | None = None,
    ) -> bool:
        return bool(self._enforcer().enforce(subject, action, resource))

    async def assign(self, subject: str, role: str, scope: str | None = None) -> None:
        _validate_scope(scope)
        enforcer = self._enforcer()
        if not enforcer.has_grouping_policy(subject, role):
            self._write(lambda: enforcer.add_grouping_policy(subject, role))

    async def revoke(self, subject: str, role: str, scope: str | None = None) -> None:
        _validate_scope(scope)
        enforcer = self._enforcer()
        if enforcer.has_grouping_policy(subject, role):
            self._write(lambda: enforcer.remove_grouping_policy(subject, role))

    async def get_roles(self, subject: str) -> list[Role]:
        return [
            self._roles.snapshot(name)
            for name in self._enforcer().get_roles_for_user(subject)
        ]

    async def create_role(self, role: CreateRole) -> Role:
        for item in role["permissions"]:
            _validate_permission(item)
        permissions = [new_permission(item) for item in role["permissions"]]
        enforcer = self._enforcer()
        rules = dict.fromkeys(
            (role["name"], item["action"], item["resource"]) for item in permissions
        )
        missing = [list(rule) for rule in rules if not enforcer.has_policy(*rule)]
        if len(missing) == 1:
            self._write(lambda: enforcer.add_policy(*missing[0]))
        elif missing:
            if (
                self._policy is not None
                and not isinstance(self._policy, str)
                and not hasattr(self._policy, "add_policies")
            ):
                raise TypeError(
                    "The Casbin adapter must support batch policy writes to create this role."
                )
            self._write(lambda: enforcer.add_policies(missing))
        return self._roles.create(role, permissions)

    async def delete_role(self, role_id: str) -> None:
        if (role := self._roles.roles.get(role_id)) is not None:
            enforcer = self._enforcer()
            if enforcer.get_filtered_policy(0, role["name"]):
                self._write(lambda: enforcer.remove_filtered_policy(0, role["name"]))
            if enforcer.get_filtered_grouping_policy(1, role["name"]):
                self._write(
                    lambda: enforcer.remove_filtered_grouping_policy(1, role["name"])
                )
            del self._roles.roles[role_id]

    async def get_permissions(self, role: str) -> list[Permission]:
        if (record := self._roles.find(role)) is not None:
            return copy_permissions(record["permissions"])
        rules = self._enforcer().get_filtered_policy(0, role)
        return [
            {"id": f"policy-{index}", "action": rule[1], "resource": rule[2]}
            for index, rule in enumerate(rules)
        ]

    async def add_permission(self, role: str, permission: PermissionInput) -> None:
        _validate_permission(permission)
        enforcer = self._enforcer()
        rule = (role, permission["action"], permission["resource"])
        if not enforcer.has_policy(*rule):
            self._write(lambda: enforcer.add_policy(*rule))
        if (record := self._roles.find(role)) is not None:
            record["permissions"].append(new_permission(permission))

    async def remove_permission(self, role: str, permission_id: str) -> None:
        record = self._roles.find(role)
        if record is None:
            return
        removed = next(
            (item for item in record["permissions"] if item["id"] == permission_id),
            None,
        )
        if removed is not None:
            enforcer = self._enforcer()
            rule = (role, removed["action"], removed["resource"])
            if enforcer.has_policy(*rule):
                self._write(lambda: enforcer.remove_policy(*rule))
            record["permissions"] = [
                item for item in record["permissions"] if item["id"] != permission_id
            ]
