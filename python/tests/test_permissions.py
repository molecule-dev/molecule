"""Verify the role lifecycle and fail-closed authorization behavior."""

import asyncio
import json
import os
import shutil
from pathlib import Path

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


async def _original_permissions(provider, javascript, config=None, fixture=None):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / f"packages/api/bonds/permissions/{provider}/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("The original Node permissions provider is required")
    library = Path(fixture).resolve() / "package.json" if fixture else None
    setup = """
    import {readFileSync} from 'node:fs';
    import {createRequire, registerHooks} from 'node:module';
    import {pathToFileURL} from 'node:url';
    if (process.argv[2]) {
      const manifest = pathToFileURL(createRequire(process.argv[2]).resolve('casbin/package.json'));
      const driver = new URL('./lib/esm/index.mjs', manifest).href;
      registerHooks({resolve(name, context, next) {
        if (name === 'casbin') return {shortCircuit:true, url:driver};
        return next(name, context);
      }});
    }
    const {createProvider} = await import(process.argv[1]);
    const config = JSON.parse(readFileSync(0, 'utf8'));
    """
    args = [source.as_uri(), *([str(library)] if library else [])]
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", setup + javascript, *args,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={"PATH": os.environ.get("PATH", os.defpath)},
    )
    output, _ = await asyncio.wait_for(child.communicate(json.dumps(config).encode()), 15)
    if child.returncode != 0:
        pytest.fail("The Node permission contract probe did not complete", pytrace=False)
    return json.loads(output)


async def test_custom_permissions_match_original_scopes_and_attribute_contract():
    original = await _original_permissions("custom", """
    const provider = createProvider();
    const rule = {id:'edit', action:'*', resource:'article', conditions:{active:true, level:2}};
    const role = await provider.createRole({name:'editor', permissions:[rule]});
    await provider.assign('alice', 'editor', 'workspace');
    await provider.assign('alice', 'editor', 'other');
    role.permissions[0].conditions.active = false;
    rule.conditions.level = 7;
    const snapshot = (await provider.getPermissions('editor'))[0];
    const suites = [{}, {scope:'workspace',active:true,level:2},
      {scope:'workspace',active:1,level:2}, {scope:'outside',active:true,level:2},
      {scope:'other',active:true,level:2}];
    const granted = await Promise.all(suites.map(context => provider.can('alice','write','article',context)));
    await provider.revoke('alice','editor','workspace');
    const remaining = (await provider.getRoles('alice')).map(role => role.scope);
    await provider.deleteRole(role.id);
    console.log(JSON.stringify({snapshot,granted,remaining,final:await provider.getRoles('alice')}));
    """)
    provider = CustomPermissions()
    rule = {"id": "edit", "action": "*", "resource": "article", "conditions": {"active": True, "level": 2}}
    role = await provider.create_role({"name": "editor", "permissions": [rule]})
    await provider.assign("alice", "editor", "workspace")
    await provider.assign("alice", "editor", "other")
    role["permissions"][0]["conditions"]["active"] = False
    rule["conditions"]["level"] = 7
    [snapshot] = await provider.get_permissions("editor")
    contexts = [{}, {"scope": "workspace", "active": True, "level": 2},
                {"scope": "workspace", "active": 1, "level": 2},
                {"scope": "outside", "active": True, "level": 2},
                {"scope": "other", "active": True, "level": 2}]
    granted = [await provider.can("alice", "write", "article", context) for context in contexts]
    assert granted == [False, True, False, False, True]
    await provider.revoke("alice", "editor", "workspace")
    remaining = [role["scope"] for role in await provider.get_roles("alice")]
    await provider.delete_role(role["id"])
    assert original == {"snapshot": snapshot, "granted": granted, "remaining": remaining,
                        "final": await provider.get_roles("alice")}


async def test_casbin_matches_original_file_inline_and_batch_contract(tmp_path):
    fixture = os.getenv("MOLECULE_TEST_CASBIN_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Casbin Node fixture is required")
    model = """[request_definition]
    r = sub, act, obj
    [policy_definition]
    p = sub, act, obj
    [role_definition]
    g = _, _
    [policy_effect]
    e = some(where (p.eft == allow))
    [matchers]
    m = g(r.sub, p.sub) && r.act == p.act && keyMatch(r.obj, p.obj)
    """
    policy_path = tmp_path / "authorization.csv"
    model_path = tmp_path / "authorization.conf"
    model_path.write_text(model)
    base_policy = "p, reader, read, article/*\ng, alice, reader\n"
    policy_path.write_text(base_policy)
    options = {"modelPath": str(model_path), "policyPath": str(policy_path), "modelText": model}
    original = await _original_permissions("casbin", """
    const provider = createProvider(config);
    const existing = await provider.can('alice','read','article/1');
    const loadedFromPath = await createProvider({modelPath:config.modelPath,policyPath:config.policyPath})
      .can('alice','read','article/2');
    const textPrecedence = await createProvider({...config,modelPath:config.modelPath+'.missing'})
      .can('alice','read','article/3');
    async function rejected(fn) {try {await fn(); return false;} catch {return true;}}
    const scoped = await rejected(() => provider.assign('bob','reader','workspace'));
    const scopedRevoke = await rejected(() => provider.revoke('alice','reader','workspace'));
    await provider.assign('bob','candidate');
    const atomicallyRejected = await rejected(() => provider.createRole({name:'candidate',permissions:[
      {id:'a',action:'read',resource:'private'},
      {id:'b',action:'write',resource:'private',conditions:{owner:'bob'}},
    ]}));
    const leaked = await provider.can('bob','read','private');
    const role = await provider.createRole({name:'writer',permissions:[
      {id:'edit',action:'edit',resource:'article/*'}, {id:'write',action:'write',resource:'article/*'},
    ]});
    const snapshot = await provider.getPermissions('writer');
    snapshot[0].action = 'delete';
    await provider.assign('alice','writer');
    const added = await Promise.all(['edit','write','delete'].map(action => provider.can('alice',action,'article/2')));
    await provider.removePermission('writer','edit');
    const removed = await provider.can('alice','edit','article/2');
    await provider.deleteRole(role.id);
    console.log(JSON.stringify({existing,loadedFromPath,textPrecedence,scoped,scopedRevoke,atomicallyRejected,leaked,
      added,removed,final:await provider.can('alice','write','article/2')}));
    """, options, fixture)
    assert original == {
        "existing": True, "loadedFromPath": True, "textPrecedence": True,
        "scoped": True, "scopedRevoke": True, "atomicallyRejected": True,
        "leaked": False, "added": [True, True, False], "removed": False, "final": False,
    }
    provider = CasbinPermissions(model_path=model_path, model_text=model, policy_path=policy_path)
    assert await provider.can("alice", "read", "article/1") == original["existing"]
    assert await CasbinPermissions(model_path=model_path, policy_path=policy_path).can(
        "alice", "read", "article/2"
    ) == original["loadedFromPath"]
    assert await CasbinPermissions(model_path=tmp_path / "missing", model_text=model, policy_path=policy_path).can(
        "alice", "read", "article/3"
    ) == original["textPrecedence"]
    with pytest.raises(ValueError, match="assignment scopes"):
        await provider.assign("bob", "reader", "workspace")
    with pytest.raises(ValueError, match="assignment scopes"):
        await provider.revoke("alice", "reader", "workspace")
    await provider.assign("bob", "candidate")
    with pytest.raises(ValueError, match="ABAC conditions"):
        await provider.create_role({"name": "candidate", "permissions": [
            {"id": "a", "action": "read", "resource": "private"},
            {"id": "b", "action": "write", "resource": "private", "conditions": {"owner": "bob"}},
        ]})
    assert await provider.can("bob", "read", "private") == original["leaked"]
    role = await provider.create_role({"name": "writer", "permissions": [
        {"id": "edit", "action": "edit", "resource": "article/*"},
        {"id": "write", "action": "write", "resource": "article/*"},
    ]})
    snapshot = await provider.get_permissions("writer")
    snapshot[0]["action"] = "delete"
    await provider.assign("alice", "writer")
    assert [await provider.can("alice", action, "article/2") for action in ("edit", "write", "delete")] == original["added"]
    await provider.remove_permission("writer", "edit")
    assert await provider.can("alice", "edit", "article/2") == original["removed"]
    await provider.delete_role(role["id"])
    assert await provider.can("alice", "write", "article/2") == original["final"]
    assert policy_path.read_text() == base_policy
