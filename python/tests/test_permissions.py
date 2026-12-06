"""Verify the role lifecycle and fail-closed authorization behavior."""

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.casbin_permissions import CasbinPermissions
from molecule_api.bonds.custom_permissions import CustomPermissions
from molecule_api.permissions import Permissions


@pytest.mark.parametrize("provider_type", [CustomPermissions, CasbinPermissions])
async def test_permission_lifecycle_and_registry_isolation(provider_type):
    permissions = Permissions(BondRegistry())
    assert not permissions.has_provider()
    with pytest.raises(LookupError):
        permissions.get_provider()
    permissions.set_provider(provider_type())
    assert permissions.has_provider()
    assert not await permissions.can("user", "read", "article")

    role = await permissions.create_role(
        {
            "name": "reader",
            "description": "Read articles",
            "permissions": [{"action": "read", "resource": "article", "id": "read"}],
        }
    )
    await permissions.assign("user", "reader")
    await permissions.assign("user", "reader")
    assert await permissions.get_roles("user") == [role]
    assert await permissions.can("user", "read", "article")
    assert not await permissions.can("user", "read", "note")
    assert not await permissions.can("other", "read", "article")
    await permissions.add_permission(
        "reader", {"action": "write", "resource": "article"}
    )
    assert await permissions.can("user", "write", "article")
    recorded = await permissions.get_permissions("reader")
    assert len(recorded) == 2 and recorded[-1]["id"].startswith("perm-")
    recorded[0]["action"] = "delete"
    assert not await permissions.can("user", "delete", "article")
    await permissions.remove_permission("reader", "read")
    assert not await permissions.can("user", "read", "article")
    await permissions.revoke("user", "reader")
    assert await permissions.get_roles("user") == []
    await permissions.assign("other", "reader")
    await permissions.delete_role(role["id"])
    assert not await permissions.can("other", "write", "article")
    assert not await permissions.get_roles("other")
    assert await permissions.get_permissions("reader") == []


async def test_custom_permissions_require_matching_scope_and_attributes():
    provider = CustomPermissions()
    await provider.create_role(
        {
            "name": "editor",
            "permissions": [
                {
                    "action": "*",
                    "resource": "article",
                    "conditions": {"published": True, "level": 2},
                },
            ],
        }
    )
    await provider.assign("user", "editor", "org:a")
    await provider.assign("user", "editor", "org:b")
    context = {"published": True, "level": 2}
    assert not await provider.can("user", "edit", "article")
    assert not await provider.can("user", "edit", "article", context)
    assert not await provider.can(
        "user", "edit", "article", {**context, "scope": "org:c"}
    )
    assert not await provider.can(
        "user", "edit", "article", {"scope": "org:a", "published": 1, "level": 2}
    )
    assert await provider.can("user", "edit", "article", {**context, "scope": "org:a"})
    assert [role["scope"] for role in await provider.get_roles("user")] == [
        "org:a",
        "org:b",
    ]
    await provider.revoke("user", "editor", "org:a")
    assert not await provider.can(
        "user", "edit", "article", {**context, "scope": "org:a"}
    )
    assert await provider.can("user", "edit", "article", {**context, "scope": "org:b"})
    disabled = CustomPermissions(wildcards=False)
    await disabled.create_role(
        {"name": "literal", "permissions": [{"action": "*", "resource": "article"}]}
    )
    await disabled.assign("user", "literal")
    assert not await disabled.can("user", "edit", "article")


async def test_casbin_rejects_all_rules_in_a_role_with_an_unsupported_condition():
    provider = CasbinPermissions()
    await provider.assign("user", "unsafe")
    with pytest.raises(ValueError, match="ABAC conditions"):
        await provider.create_role(
            {
                "name": "unsafe",
                "permissions": [
                    {"action": "read", "resource": "article"},
                    {
                        "action": "write",
                        "resource": "article",
                        "conditions": {"owner": True},
                    },
                ],
            }
        )
    assert not await provider.can("user", "read", "article")
    assert not await provider.can("user", "write", "article")
    assert await provider.get_permissions("unsafe") == []
    with pytest.raises(ValueError, match="ABAC conditions"):
        await provider.add_permission(
            "unsafe",
            {"action": "write", "resource": "article", "conditions": {"owner": True}},
        )
    with pytest.raises(ValueError, match="assignment scopes"):
        await provider.assign("new", "unsafe", "org:private")
    assert not await provider.get_roles("new")


async def test_casbin_loads_custom_matchers_and_file_policies(tmp_path):
    model = tmp_path / "model.conf"
    model.write_text(
        "[request_definition]\nr = sub, act, obj\n"
        "[policy_definition]\np = sub, act, obj\n"
        "[role_definition]\ng = _, _\n"
        "[policy_effect]\ne = some(where (p.eft == allow))\n"
        "[matchers]\nm = g(r.sub, p.sub) && keyMatch(r.obj, p.obj) && r.act == p.act\n",
        encoding="utf-8",
    )
    policy = tmp_path / "policy.csv"
    policy.write_text(
        "p, editor, read, /articles/*\ng, owner, editor\n", encoding="utf-8"
    )
    provider = CasbinPermissions(model_path=model, policy_path=policy)
    assert await provider.can("owner", "read", "/articles/first")
    assert not await provider.can("owner", "write", "/articles/first")
    assert await provider.get_permissions("editor") == [
        {"id": "policy-0", "action": "read", "resource": "/articles/*"}
    ]
    await provider.revoke("owner", "editor")
    assert not await provider.can("owner", "read", "/articles/first")
