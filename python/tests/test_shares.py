"""Exercise share role precedence and explicit parent-authorized mutations."""

import asyncio
import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.access import OwnershipResolvers
from molecule_api.resources.shares import (
    ShareGrantInput,
    ShareLinkInput,
    SharePatch,
    ShareRoutes,
    Shares,
)
from molecule_api.server import SHARE, USER, create_app


async def test_original_share_service_contract(
    resource_database, run_original_resource_database
):
    user = "11111111-2222-4555-8222-111111111111"
    owner = "22222222-3333-4555-8222-222222222222"
    target = {"resourceType": "document", "resourceId": "guide"}
    expected = await run_original_resource_database(
        "share",
        r"""
        try {
          const {user, owner, target} = data;
          const scope = [target.resourceType, target.resourceId];
          const entry = {...target, role:'viewer', principalType:'user', principalId:user};
          const created = await Promise.all(Array.from({length:5}, () =>
            provider.grantShare({...entry, grantedBy:owner})));
          const direct = await provider.grantShare({...entry, role:'editor'});
          const patch = await provider.updateShare(direct.id, {role:'owner', expiresAt:'2000-01-01T00:00:00Z'});
          const principal = await provider.getPrincipalRole(...scope, 'user', user);
          await provider.grantShare({...entry, principalType:'public', principalId:'*', role:'commenter'});
          await provider.grantShare({...entry, principalType:'team', principalId:'team', role:'editor'});
          const userShares = await provider.listSharesForUser(user);
          const publicPage = await provider.listShares(...scope, {principalType:'public', limit:1});
          const roles = [await provider.getEffectiveRole(...scope, user, ['team','team']),
            await provider.getEffectiveRole(...scope, null),
            await provider.canAccess(...scope, 'editor', user, ['team']),
            await provider.canAccess(...scope, 'owner', user, ['team'])];
          await provider.revokeShare(...scope, 'team', 'team');
          const roleAfter = await provider.getEffectiveRole(...scope, user, ['team']);
          await provider.revokeShareById(direct.id);
          const gone = await provider.getShareById(direct.id);
          const link = await provider.createShareLink({...target, role:'viewer', createdBy:owner});
          const expired = await provider.createShareLink({...target, role:'editor', expiresAt:'2000-01-01T00:00:00Z'});
          const live = await provider.resolveShareLink(link.slug);
          const elapsed = await provider.resolveShareLink(expired.slug);
          const revoked = await Promise.all(Array.from({length:4}, () => provider.revokeShareLink(link.id)));
          const after = await provider.resolveShareLink(link.slug);
          const links = await provider.listShareLinks(...scope);
          console.log(JSON.stringify({
            grant:[new Set(created.map(row => row.id)).size, direct.id === created[0].id,
              direct.grantedBy, patch.role], principal, gone, roles, roleAfter, userShares,
            publicPage:[publicPage.total, publicPage.limit, publicPage.offset, publicPage.data[0].role],
            link:[/^[a-f0-9]{32}$/.test(link.slug), live.createdBy, live.role, elapsed,
              new Set(revoked.map(row => new Date(row.revokedAt).toISOString())).size,
              revoked.every(row => Boolean(row.revokedAt)),
              after, links.map(row => row.role).sort()],
          }));
        } finally { await pool.end(); }
        """,
        ("resource-shares.sql", "resource-share-links.sql"),
        {"user": user, "owner": owner, "target": target},
    )
    bonds = _bonds(resource_database)
    app = create_app(bonds, [SHARE])
    shares = bonds.require("share", as_type=Shares)
    scope = (target["resourceType"], target["resourceId"])
    entry = {**target, "role": "viewer", "principalType": "user", "principalId": user}
    expiry = datetime(2000, 1, 1, tzinfo=UTC)
    async with app.router.lifespan_context(app):
        created = await asyncio.gather(
            *(shares.grant(ShareGrantInput(**entry), owner) for _ in range(5))
        )
        direct = await shares.grant(ShareGrantInput(**{**entry, "role": "editor"}))
        patch = await shares.update(
            direct["id"], SharePatch(role="owner", expiresAt=expiry)
        )
        principal = await shares.principal_role(*scope, "user", user)
        await shares.grant(
            ShareGrantInput(
                **target, principalType="public", principalId="*", role="commenter"
            )
        )
        await shares.grant(
            ShareGrantInput(
                **target, principalType="team", principalId="team", role="editor"
            )
        )
        user_shares = await shares.for_user(user)
        public_page = await shares.page(*scope, principal_type="public", limit=1)
        roles = [
            await shares.effective_role(*scope, user, ["team", "team"]),
            await shares.effective_role(*scope, None),
            await shares.can_access(*scope, "editor", user, ["team"]),
            await shares.can_access(*scope, "owner", user, ["team"]),
        ]
        await shares.revoke(*scope, "team", "team")
        role_after = await shares.effective_role(*scope, user, ["team"])
        await shares.revoke_by_id(direct["id"])
        gone = await shares.get(direct["id"])
        link = await shares.create_link(ShareLinkInput(**target, role="viewer"), owner)
        expired = await shares.create_link(
            ShareLinkInput(**target, role="editor", expiresAt=expiry)
        )
        live = await shares.resolve_link(link["slug"])
        elapsed = await shares.resolve_link(expired["slug"])
        revoked = await asyncio.gather(
            *(shares.revoke_link(link["id"]) for _ in range(4))
        )
        after = await shares.resolve_link(link["slug"])
        links = await shares.list_links(*scope)
    assert {
        "grant": [
            len({row["id"] for row in created}),
            direct["id"] == created[0]["id"],
            direct["grantedBy"],
            patch["role"],
        ],
        "principal": principal,
        "gone": gone,
        "roles": roles,
        "roleAfter": role_after,
        "userShares": user_shares,
        "publicPage": [
            public_page["total"],
            public_page["limit"],
            public_page["offset"],
            public_page["data"][0]["role"],
        ],
        "link": [
            len(bytes.fromhex(link["slug"])) == 16,
            live["createdBy"],
            live["role"],
            elapsed,
            len({row["revokedAt"] for row in revoked}),
            all(row["revokedAt"] for row in revoked),
            after,
            sorted(row["role"] for row in links),
        ],
    } == expected


async def test_original_share_routes_authorize_each_parent_and_throttle_public_links(
    run_original_resource_database,
):
    outcome = await run_original_resource_database(
        "share",
        r"""
        const {default: express} = await import('express');
        const {bond} = await import('@molecule/api-bond');
        const app = express();
        const owner = '11111111-2222-4555-8222-111111111111';
        const viewer = '22222222-3333-4555-8222-222222222222';
        const buckets = new Map();
        bond('rate-limit', {consume: async key => {
          const count = (buckets.get(key) ?? 0) + 1;
          buckets.set(key, count);
          return {allowed:count <= 5, total:5, remaining:Math.max(0,5-count),
            resetAt:new Date(Date.now()+60_000), retryAfter:60};
        }});
        app.use(express.json());
        app.use((req, res, next) => {
          const persona = req.get('x-fixture-persona');
          if (persona) res.locals.session = {userId:persona === 'owner' ? owner : viewer};
          next();
        });
        for (const route of provider.routes) {
          app[route.method]('/api' + route.path,
            ...route.middlewares.map(name => provider.requestHandlerMap[name]),
            provider.requestHandlerMap[route.handler]);
        }
        app.post('/manage/resource-shares', provider.create);
        app.patch('/manage/resource-shares/:id', provider.update);
        app.delete('/manage/resource-shares/:id', provider.del);
        app.post('/manage/resource-share-links', provider.createLink);
        app.post('/manage/resource-share-links/:id/revoke', provider.revokeLink);
        const server = app.listen(0, '127.0.0.1');
        try {
          await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
          });
          const origin = 'http://127.0.0.1:' + server.address().port;
          const trace = [];
          const call = async (method, path, persona, body) => {
            const headers = {'content-type':'application/json'};
            if (persona) headers['x-fixture-persona'] = persona;
            const response = await fetch(origin + path, {method,headers,body:JSON.stringify(body)});
            trace.push([response.status, response.headers.get('cache-control')]);
            return response.headers.get('content-type')?.includes('application/json')
              ? response.json() : null;
          };
          const target = {resourceType:'document',resourceId:'guide',role:'commenter'};
          const grant = {...target,principalType:'user',principalId:viewer,role:'editor'};
          const parent = '/api/resource-shares/document/guide';
          const links = '/api/resource-share-links/document/guide';
          const manage = '/manage/resource-shares';
          const manageLinks = '/manage/resource-share-links';
          await call('GET', parent);
          await call('POST', '/api/resource-shares', 'owner', grant);
          await call('POST', manage, 'owner', grant);
          provider.setShareAdminAuthorizer((type,id,user) => type === 'document' && id === 'guide' && user === owner);
          await call('POST', manage, 'viewer', grant);
          const share = await call('POST', manage, 'owner', grant);
          await call('GET', parent, 'viewer');
          const listing = await call('GET', parent + '?offset=-1', 'owner');
          const role = await call('GET', parent + '/role', 'viewer');
          await call('PATCH', manage + '/' + share.id, 'viewer', {role:'owner'});
          const updated = await call('PATCH', manage + '/' + share.id, 'owner', {role:'viewer'});
          await call('DELETE', manage + '/' + share.id, 'owner');
          const removed = await call('GET', parent + '/role', 'viewer');
          await call('POST', manageLinks, 'viewer', target);
          const link = await call('POST', manageLinks, 'owner', target);
          await call('GET', links, 'viewer');
          const listed = await call('GET', links, 'owner');
          const route = '/api/resource-share-links/resolve/' + link.slug;
          const resolved = await call('GET', route);
          const revoke = manageLinks + '/' + link.id + '/revoke';
          await call('POST', revoke, 'viewer');
          const revoked = await call('POST', revoke, 'owner');
          await call('GET', route);
          for (let index=0; index<4; index++) await call('GET', '/api/resource-share-links/resolve/missing');
          console.log(JSON.stringify({trace, grantOwner:share.grantedBy === owner,
            page:[listing.total,listing.offset,listing.data[0]?.id === share.id],
            roles:[role.role,updated.role,removed.role],
            link:[listed.data[0]?.id === link.id,resolved.role,Boolean(revoked.revokedAt)],
            buckets:buckets.size}));
        } finally { await new Promise(resolve => server.close(resolve)); await pool.end(); }
        """,
        ("resource-shares.sql", "resource-share-links.sql"),
        {},
    )
    no_store = "no-store"
    assert outcome == {
        "trace": [
            [401, None],
            [404, None],
            [403, None],
            [403, None],
            [201, no_store],
            [403, None],
            [200, no_store],
            [200, no_store],
            [403, None],
            [200, no_store],
            [204, None],
            [200, no_store],
            [403, None],
            [201, no_store],
            [403, None],
            [200, no_store],
            [200, no_store],
            [403, None],
            [200, no_store],
            [404, no_store],
            [404, no_store],
            [404, no_store],
            [404, no_store],
            [429, no_store],
        ],
        "grantOwner": True,
        "page": [1, 0, True],
        "roles": ["editor", "viewer", None],
        "link": [True, "commenter", True],
        "buckets": 1,
    }


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_grants_merge_with_team_and_public_roles_and_expire(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [SHARE])
    shares = bonds.require("share", as_type=Shares)
    user, team, grantor = (str(uuid4()) for _ in range(3))
    expired = datetime.now(UTC) - timedelta(days=1)
    data = {"resourceType": "document", "resourceId": "guide"}
    async with app.router.lifespan_context(app):
        entries = await asyncio.gather(
            *(
                shares.grant(
                    ShareGrantInput(
                        **data, principalType="user", principalId=user, role="viewer"
                    ),
                    grantor,
                )
                for _ in range(5)
            )
        )
        assert len({entry["id"] for entry in entries}) == 1
        direct = await shares.grant(
            ShareGrantInput(
                **data,
                principalType="user",
                principalId=user,
                role="owner",
                expiresAt=expired,
            ),
        )
        assert direct["id"] == entries[0]["id"] and direct["grantedBy"] == grantor
        await shares.grant(
            ShareGrantInput(
                **data, principalType="public", principalId="*", role="commenter"
            )
        )
        await shares.grant(
            ShareGrantInput(
                **data, principalType="team", principalId=team, role="editor"
            )
        )
        assert await shares.principal_role("document", "guide", "user", user) is None
        assert not await shares.for_user(user)
        assert await shares.effective_role("document", "guide", None) == "commenter"
        assert (
            await shares.effective_role("document", "guide", user, [team, team])
            == "editor"
        )
        assert await shares.can_access("document", "guide", "commenter", user, [team])
        assert not await shares.can_access("document", "guide", "owner", user, [team])
        assert await shares.revoke("document", "guide", "team", team)
        assert (
            await shares.effective_role("document", "guide", user, [team])
            == "commenter"
        )
        assert (await shares.page("document", "guide", principal_type="public"))[
            "total"
        ] == 1

        link = await shares.create_link(
            ShareLinkInput(**data, role="viewer", expiresAt=expired)
        )
        missing = await shares.resolve_link(link["slug"])
        assert missing is None
        revoked = await asyncio.gather(
            *(shares.revoke_link(link["id"]) for _ in range(4))
        )
        assert len({entry["revokedAt"] for entry in revoked}) == 1


def test_sharing_http_preserves_parent_gate_and_public_token_scope(resource_database):
    bonds = _bonds(resource_database)
    owners = OwnershipResolvers()
    limiter = MemoryRateLimit(RateLimitOptions(maximum=5))
    bonds.bond("share-ownership", owners)
    bonds.bond("rate-limit", limiter)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    app = create_app(bonds, [SHARE, USER])
    shares = bonds.require("share", as_type=Shares)
    routes = ShareRoutes(shares, app.state.sessions, owners, limiter)
    app.include_router(routes.router(allow_mutations=True), prefix="/manage")
    with TestClient(app) as client:
        credentials = []
        for name in ("share-author", "share-reader"):
            signed = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert signed.status_code == 201
            credentials.append(signed.json()["accessToken"])
        owner, viewer = ({"Authorization": f"Bearer {token}"} for token in credentials)
        owner_id, viewer_id = (tokens.verify(token)["userId"] for token in credentials)
        client.cookies.clear()
        grant = {
            "resourceType": "document",
            "resourceId": "guide",
            "principalType": "user",
            "principalId": viewer_id,
            "role": "editor",
            "grantedBy": viewer_id,
        }
        parent = "/api/resource-shares/document/guide"
        assert client.get(parent).status_code == 401
        assert (
            client.post("/api/resource-shares", headers=owner, json=grant).status_code
            == 404
        )
        assert client.get(parent, headers=owner).status_code == 403
        assert (
            client.post(
                "/manage/resource-shares", headers=owner, json=grant
            ).status_code
            == 403
        )
        owners.register(
            "document",
            lambda context: (
                context.user_id == owner_id and context.resource_id == "guide"
            ),
        )
        assert (
            client.post(
                "/manage/resource-shares", headers=viewer, json=grant
            ).status_code
            == 403
        )

        created = client.post("/manage/resource-shares", headers=owner, json=grant)
        assert created.status_code == 201
        row = created.json()
        assert row["grantedBy"] == owner_id
        assert client.get(parent, headers=owner).json()["data"] == [row]
        assert client.get(parent, headers=viewer).status_code == 403
        assert client.get(parent + "/role", headers=viewer).json() == {"role": "editor"}
        scope = f"/manage/resource-shares/{row['id']}"
        assert (
            client.patch(scope, headers=viewer, json={"role": "owner"}).status_code
            == 403
        )
        assert (
            client.patch(scope, headers=owner, json={"role": "viewer"}).json()["role"]
            == "viewer"
        )
        assert client.get(parent + "/role", headers=viewer).json() == {"role": "viewer"}
        assert client.delete(scope, headers=owner).status_code == 204
        assert client.get(parent + "/role", headers=viewer).json() == {"role": None}

        link_data = {
            "resourceType": "document",
            "resourceId": "guide",
            "role": "commenter",
        }
        assert (
            client.post(
                "/manage/resource-share-links", headers=viewer, json=link_data
            ).status_code
            == 403
        )
        issued = client.post(
            "/manage/resource-share-links", headers=owner, json=link_data
        )
        assert (
            issued.status_code == 201 and issued.headers["cache-control"] == "no-store"
        )
        link = issued.json()
        assert (
            client.get(
                "/api/resource-share-links/document/guide", headers=viewer
            ).status_code
            == 403
        )
        listing = client.get("/api/resource-share-links/document/guide", headers=owner)
        assert (
            listing.status_code == 200
            and listing.headers["cache-control"] == "no-store"
        )
        assert listing.json() == {"data": [link]}
        resolve_path = f"/api/resource-share-links/resolve/{link['slug']}"
        resolved = client.get(resolve_path)
        assert (
            resolved.status_code == 200
            and resolved.headers["cache-control"] == "no-store"
        )
        assert resolved.json()["role"] == "commenter"
        revoke_path = f"/manage/resource-share-links/{link['id']}/revoke"
        assert client.post(revoke_path, headers=viewer).status_code == 403
        assert client.post(revoke_path, headers=owner).json()["revokedAt"] is not None
        assert client.get(resolve_path).status_code == 404
        for _ in range(3):
            assert (
                client.get("/api/resource-share-links/resolve/missing").status_code
                == 404
            )
        assert (
            client.get("/api/resource-share-links/resolve/missing").status_code == 429
        )
