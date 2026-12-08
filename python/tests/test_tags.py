"""Exercise tag authorization, taxonomy, and polymorphic associations."""

import asyncio
import json
import secrets
import shutil
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.custom_permissions import CustomPermissions
from molecule_api.permissions import Permissions
from molecule_api.resources.tags import (
    TAG_ADMIN_PERMISSION,
    TAG_PERMISSION_ACTION,
    TAG_PERMISSION_RESOURCE,
    TagOwnership,
    TagOwnershipResolvers,
    Tags,
    is_tag_admin,
)
from molecule_api.server import TAG, USER, create_app
from molecule_api.session import Session


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_tag_registries_and_admin_predicate_match_original_typescript():
    node = shutil.which("node")
    directory = Path(__file__).resolve().parents[2] / "packages/api/resources/tag/src"
    if not node or not directory.is_dir():
        pytest.skip("Node and the original TypeScript tag policy are required")
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { registerHooks } from 'node:module';
        const modules = {
          '@molecule/api-logger': 'export const logger = { debug() {}, warn() {} };',
          '@molecule/api-i18n': 'export const t = (_, values, options) => options.defaultValue;',
          '@molecule/api-permissions': 'export const hasProvider = () => false; export const can = async () => false;',
        };
        registerHooks({
          resolve(specifier, context, next) {
            return modules[specifier] ? {
              shortCircuit: true,
              url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]),
            } : next(specifier, context);
          },
        });
        const base = process.argv[1];
        const tags = await import(base + '/registry.ts');
        const auth = await import(base + '/authorizers/index.ts');
        const parent = { resourceType: 'article', resourceId: 'fixture', userId: 'owner' };
        const decisions = [await tags.isTagWriteAuthorized(parent)];
        const resolver = context => context.userId === 'owner';
        tags.registerTagOwnershipResolver('article', resolver);
        decisions.push(tags.getTagOwnershipResolver('article') === resolver);
        decisions.push(await tags.isTagWriteAuthorized(parent));
        decisions.push(await tags.isTagWriteAuthorized({ ...parent, userId: 'other' }));
        decisions.push(tags.unregisterTagOwnershipResolver('article'));
        decisions.push(tags.unregisterTagOwnershipResolver('article'));
        tags.registerTagOwnershipResolver('article', async () => { throw new Error('fixture'); });
        decisions.push(await tags.isTagWriteAuthorized(parent));
        tags.clearTagOwnershipResolvers();
        decisions.push(await tags.isTagWriteAuthorized(parent));
        const claims = [
          undefined, { isAdmin: true }, { userId: 'fixture' },
          { userId: 'fixture', isAdmin: true }, { userId: 'fixture', isAdmin: 'true' },
          { userId: 'fixture', roles: ['admin'] }, { userId: 'fixture', role: 'admin' },
          { userId: 'fixture', permissions: ['tag:manage'] },
        ];
        const admin = await Promise.all(claims.map(session => auth.isTagAdmin({ locals: { session } })));
        console.log(JSON.stringify({
          decisions, admin, constants: [auth.TAG_ADMIN_PERMISSION, auth.TAG_PERMISSION_ACTION, auth.TAG_PERMISSION_RESOURCE],
        }));
        """,
        directory.as_uri(),
        env={},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(process.communicate(), 10)
    assert process.returncode == 0, diagnostic.decode()

    owners = TagOwnershipResolvers()
    parent = TagOwnership("article", "fixture", "owner")
    decisions = [await owners.allows(parent)]

    def resolver(context):
        return context.user_id == "owner"

    owners.register("article", resolver)
    decisions.extend(
        (
            owners.get("article") is resolver,
            await owners.allows(parent),
            await owners.allows(TagOwnership("article", "fixture", "other")),
            owners.unregister("article"),
            owners.unregister("article"),
        )
    )

    async def unavailable(_parent):
        raise OSError("fixture")

    owners.register("article", unavailable)
    decisions.append(await owners.allows(parent))
    owners.clear()
    decisions.append(await owners.allows(parent))

    permissions = Permissions(BondRegistry())
    sessions = (
        None,
        Session("", "device", None, {"isAdmin": True}),
        Session("fixture", "device", None),
        Session("fixture", "device", None, {"isAdmin": True}),
        Session("fixture", "device", None, {"isAdmin": "true"}),
        Session("fixture", "device", None, {"roles": ["admin"]}),
        Session("fixture", "device", None, {"role": "admin"}),
        Session("fixture", "device", None, {"permissions": ["tag:manage"]}),
    )
    assert {
        "decisions": decisions,
        "admin": [await is_tag_admin(session, permissions) for session in sessions],
        "constants": [
            TAG_ADMIN_PERMISSION,
            TAG_PERMISSION_ACTION,
            TAG_PERMISSION_RESOURCE,
        ],
    } == json.loads(output)


async def test_concurrent_tag_creation_and_idempotent_attachment(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [TAG])
    tags = bonds.require("tag", as_type=Tags)
    async with app.router.lifespan_context(app):
        records = await asyncio.gather(
            *(tags.create("Café au lait", None, None) for _ in range(5))
        )
        assert {record["slug"] for record in records} == {
            "cafe-au-lait",
            "cafe-au-lait-2",
            "cafe-au-lait-3",
            "cafe-au-lait-4",
            "cafe-au-lait-5",
        }
        tag_id, parent = records[0]["id"], str(uuid4())
        links = await asyncio.gather(
            *(tags.add(tag_id, "article", parent) for _ in range(5))
        )
        assert len({link["id"] for link, _ in links}) == 1
        assert sum(created for _, created in links) == 1
        assert (await tags.popular(1))[0] == {
            "id": tag_id,
            "name": records[0]["name"],
            "slug": records[0]["slug"],
            "color": None,
            "count": 1,
        }
        assert await tags.delete(tag_id)
        assert not await tags.remove(tag_id, "article", parent)


def test_tag_routes_require_admin_claim_or_grant_and_fail_closed_for_associations(
    resource_database,
    monkeypatch,
):
    bonds = _bonds(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    owners = TagOwnershipResolvers()
    bonds.bond("tag-ownership", owners)
    permissions = CustomPermissions()
    bonds.bond("permissions", permissions)
    app = create_app(bonds, [USER, TAG])
    with TestClient(app) as client:
        accounts = []
        for username in ("tag-author", "tag-reader"):
            response = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert response.status_code == 201
            accounts.append(response.json())
        client.cookies.clear()
        editor_token, reader_token = (account["accessToken"] for account in accounts)
        editor = {"Authorization": f"Bearer {editor_token}"}
        reader = {"Authorization": f"Bearer {reader_token}"}
        editor_id = tokens.verify(editor_token)["userId"]
        reader_claims = tokens.verify(reader_token)

        url = "/api/tags"
        assert client.get(url).json() == []
        assert client.post(url, json={"name": "Verified"}).status_code == 401
        assert (
            client.post(
                url, headers=editor, json={"name": "Verified", "isAdmin": True}
            ).status_code
            == 403
        )
        client.portal.call(
            permissions.create_role,
            {
                "name": "taxonomy",
                "permissions": [{"action": "manage", "resource": "tag"}],
            },
        )
        client.portal.call(permissions.assign, f"user:{editor_id}", "taxonomy")
        assert (
            client.post(url, headers=editor, json={"name": "   "}).json()["errorKey"]
            == "tag.error.nameRequired"
        )
        assert (
            client.post(url, headers=editor, json={"name": "☕"}).json()["errorKey"]
            == "tag.error.invalidName"
        )
        tag = client.post(
            url, headers=editor, json={"name": " Verified ", "color": "#ffcc00"}
        ).json()
        assert tag["slug"] == "verified"
        assert client.get(f"{url}/{tag['id']}").json() == tag
        assert client.get(f"{url}/popular").json() == [
            {
                "id": tag["id"],
                "name": "Verified",
                "slug": "verified",
                "color": "#ffcc00",
                "count": 0,
            }
        ]
        assert (
            client.patch(
                f"{url}/{tag['id']}", headers=reader, json={"name": "Edited"}
            ).status_code
            == 403
        )
        assert client.delete(f"{url}/{tag['id']}", headers=reader).status_code == 403

        parent = str(uuid4())
        links = f"/api/article/{parent}/tags"
        assert client.post(links, json={"tagId": tag["id"]}).status_code == 401
        denied = client.post(links, headers=editor, json={"tagId": tag["id"]})
        assert denied.status_code == 404

        async def unavailable(_context):
            raise RuntimeError("Owner lookup unavailable")

        owners.register("article", unavailable)
        assert (
            client.post(links, headers=editor, json={"tagId": tag["id"]}).json()
            == denied.json()
        )

        async def can_manage(context):
            return context.user_id == editor_id and context.resource_id == parent

        owners.register("article", can_manage)
        assert client.post(links, headers=reader, json={}).json() == denied.json()
        assert (
            client.post(links, headers=editor, json={}).json()["errorKey"]
            == "tag.error.tagIdRequired"
        )
        linked = client.post(links, headers=editor, json={"tagId": tag["id"]})
        assert linked.status_code == 201
        duplicate = client.post(links, headers=editor, json={"tagId": tag["id"]})
        assert duplicate.status_code == 200
        assert duplicate.json() == linked.json()
        assert client.get(f"{url}/verified/resources").json() == {
            "tag": tag,
            "resources": [
                {
                    "resourceType": "article",
                    "resourceId": parent,
                    "taggedAt": linked.json()["createdAt"],
                }
            ],
        }
        assert (
            client.get(
                f"{url}/verified/resources", params={"resourceType": "post"}
            ).json()["resources"]
            == []
        )
        assert client.get(f"{url}/popular", params={"limit": 1}).json()[0]["count"] == 1
        assert (
            client.delete(f"{links}/{tag['id']}", headers=reader).json()
            == denied.json()
        )
        assert client.delete(f"{links}/{tag['id']}", headers=editor).status_code == 204
        assert (
            client.delete(f"{links}/{tag['id']}", headers=editor).json()["errorKey"]
            == "tag.error.associationNotFound"
        )

        signed = tokens.sign({**reader_claims, "permissions": ["tag:manage"]}, 60)
        signed_admin = {"Authorization": f"Bearer {signed}"}
        renamed = client.patch(
            f"{url}/{tag['id']}",
            headers=signed_admin,
            json={"name": "Renamed", "color": None},
        )
        assert renamed.json()["slug"] == "verified"
        assert renamed.json()["name"] == "Renamed"
        assert renamed.json()["color"] is None
        assert (
            client.delete(f"{url}/{tag['id']}", headers=signed_admin).status_code == 204
        )
        assert client.get(f"{url}/{tag['id']}").status_code == 404

        async def unavailable_operation(*_args, **_kwargs):
            raise RuntimeError("Private fixture diagnostic.")

        for operation, method, path, payload, key, message in (
            ("list_tags", "GET", url, None, "listFailed", "Failed to list tags"),
            (
                "popular",
                "GET",
                f"{url}/popular",
                None,
                "popularFailed",
                "Failed to fetch popular tags",
            ),
            (
                "list_resources",
                "GET",
                f"{url}/verified/resources",
                None,
                "getBySlugFailed",
                "Failed to get resources by tag slug",
            ),
            (
                "get",
                "GET",
                f"{url}/{tag['id']}",
                None,
                "readFailed",
                "Failed to read tag",
            ),
            (
                "create",
                "POST",
                url,
                {"name": "Valid"},
                "createFailed",
                "Failed to create tag",
            ),
            (
                "update",
                "PATCH",
                f"{url}/{tag['id']}",
                {},
                "updateFailed",
                "Failed to update tag",
            ),
            (
                "delete",
                "DELETE",
                f"{url}/{tag['id']}",
                None,
                "deleteFailed",
                "Failed to delete tag",
            ),
            (
                "add",
                "POST",
                links,
                {"tagId": tag["id"]},
                "addFailed",
                "Failed to add tag to resource",
            ),
            (
                "remove",
                "DELETE",
                f"{links}/{tag['id']}",
                None,
                "removeFailed",
                "Failed to remove tag from resource",
            ),
        ):
            with monkeypatch.context() as patch:
                patch.setattr(Tags, operation, unavailable_operation)
                failed = client.request(method, path, headers=editor, json=payload)
            assert failed.status_code == 500
            assert failed.json() == {"error": message, "errorKey": f"tag.error.{key}"}


def test_popular_tag_count_matches_number_conversion_on_live_database(
    resource_database,
):
    bonds = _bonds(resource_database)
    with TestClient(create_app(bonds, [TAG])) as client:
        assert client.portal is not None
        tags = bonds.require("tag", as_type=Tags)
        for name in ("First", "Second", "Third"):
            client.portal.call(tags.create, name, None, None)
        for raw, expected in (("0x2", 2), ("1e0", 1), ("1bad", 3), ("-2", 1), ("0", 3)):
            response = client.get("/api/tags/popular", params={"limit": raw})
            assert response.status_code == 200
            assert len(response.json()) == expected
