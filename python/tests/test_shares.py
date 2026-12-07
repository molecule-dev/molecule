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
    ShareRoutes,
    Shares,
)
from molecule_api.server import SHARE, USER, create_app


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
        assert len(listing.json()) == 1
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
