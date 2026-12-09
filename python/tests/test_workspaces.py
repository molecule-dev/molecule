"""Verify workspace roles, scoped invites, and the last-owner invariant."""

import asyncio
import secrets
from datetime import timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.http import ApiError
from molecule_api.resources.workspaces import CreateWorkspace, InviteMember, Workspaces
from molecule_api.server import USER, WORKSPACE, create_app


async def test_original_workspace_routes(compare_mounted_resource):
    detail = "/:workspace"
    invites = detail + "/invites"
    accept = "/invites/accept"
    member = detail + "/members/:observer"
    owner = detail + "/members/:owner"
    await compare_mounted_resource(
        "workspace",
        None,
        ("users.sql", "workspaces.sql"),
        WORKSPACE,
        [
            ["GET", "", "none", None],
            ["POST", "", "owner", {"name": "Team Space"}, "workspace"],
            ["POST", "", "owner", {"name": "Team Space"}, "duplicate"],
            ["GET", detail, "owner", None],
            ["GET", detail, "outsider", None],
            ["GET", "", "outsider", None],
            ["GET", detail + "/members", "owner", None],
            ["PATCH", detail, "owner", {"name": "Updated"}],
            [
                "POST",
                invites,
                "outsider",
                {"email": "Guest@Example.test", "role": "member"},
            ],
            [
                "POST",
                invites,
                "owner",
                {"email": "Guest@Example.test", "role": "member"},
                {"invite": "id", "token": "token"},
            ],
            ["GET", invites, "owner", None],
            ["POST", accept, "outsider", {"token": ":token"}],
            ["POST", accept, "observer", {"token": ":token"}],
            ["POST", accept, "observer", {"token": ":token"}],
            ["GET", invites, "owner", None],
            ["GET", "?limit=1", "observer", None],
            ["PATCH", detail, "observer", {"name": "Guest update"}],
            ["PATCH", member, "owner", {"role": "admin"}],
            ["PATCH", member, "observer", {"role": "owner"}],
            ["PATCH", owner, "observer", {"role": "member"}],
            ["DELETE", owner, "owner", None],
            [
                "POST",
                invites,
                "owner",
                {"email": "other@example.test"},
                {"revoked": "id", "revokedtoken": "token"},
            ],
            ["DELETE", invites + "/:revoked", "owner", None],
            ["POST", accept, "outsider", {"token": ":revokedtoken"}],
            ["DELETE", member, "observer", None],
            ["GET", detail, "observer", None],
            ["DELETE", detail, "owner", None],
            ["DELETE", "/:duplicate", "owner", None],
            ["GET", "", "owner", None],
        ],
        generated_timestamps=("expiresAt", "acceptedAt", "joinedAt"),
        same_database_engine=True,
        signup_fields={
            "owner": {"email": "owner@example.test"},
            "observer": {"email": "guest@example.test"},
            "outsider": {"email": "other@example.test"},
        },
    )


async def test_original_concurrent_workspace_writes(run_original_resource_database):
    result = await run_original_resource_database(
        "workspace",
        r"""
        try {
          const owner = '11111111-2222-4555-8222-111111111111';
          const other = '22222222-3333-4555-8222-222222222222';
          const account = '33333333-4444-4555-8222-333333333333';
          await database.create('users',{id:account,username:'invitee',email:'guest@example.test'});
          const workspaces = await Promise.all(Array.from({length:5},()=>provider.createWorkspace(owner,{name:'Concurrent'})));
          const first = workspaces.find(row=>row.slug==='concurrent');
          await database.create('workspace_members',{workspaceId:first.id,userId:other,role:'owner'});
          const outcomes = await Promise.allSettled([
            provider.updateMemberRole(first.id,owner,'admin','owner'),
            provider.removeMember(first.id,other,'owner'),
          ]);
          const owners = (await provider.listMembers(first.id)).filter(row=>row.role==='owner');
          const invites = await Promise.all(Array.from({length:5},(_,i)=>
            provider.inviteMember(first.id,i%2?'GUEST@example.test':'guest@example.test','owner')));
          const claims = await Promise.allSettled(Array.from({length:4},()=>provider.acceptInvite(invites[0].token,account)));
          console.log(JSON.stringify({slugs:workspaces.map(row=>row.slug).sort(),owners:owners.length,
            changes:outcomes.map(result=>result.status==='fulfilled'?'ok':result.reason.code).sort(),
            inviteCount:new Set(invites.map(row=>row.id)).size,
            claims:claims.map(result=>result.status==='fulfilled'?result.value.role:result.reason.code).sort(),
          }));
        } finally { await pool.end(); }
        """,
        ("users.sql", "workspaces.sql"),
        {},
    )
    assert result == {
        "slugs": ["concurrent", *(f"concurrent-{index}" for index in range(2, 6))],
        "owners": 1,
        "changes": ["ok", "workspace.error.lastOwner"],
        "inviteCount": 1,
        "claims": ["member", *(["workspace.error.invalidInvite"] * 3)],
    }


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_concurrent_workspace_writes_preserve_slugs_owner_and_invite_claim(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, WORKSPACE])
    workspaces = bonds.require("workspace", as_type=Workspaces)
    owner, successor, invitee = str(uuid4()), str(uuid4()), str(uuid4())
    async with app.router.lifespan_context(app):
        created = await asyncio.gather(
            *(
                workspaces.create(owner, CreateWorkspace(name="Équipe"))
                for _ in range(4)
            )
        )
        assert {row["slug"] for row in created} == {
            "equipe",
            "equipe-2",
            "equipe-3",
            "equipe-4",
        }
        workspace = created[0]["id"]
        assert (await workspaces.membership(workspace, owner))["role"] == "owner"
        await workspaces.store.create(
            "workspace_members",
            {"workspaceId": workspace, "userId": successor, "role": "owner"},
        )

        async def leave(user):
            try:
                await workspaces.remove(workspace, user, user)
                return 204
            except ApiError as error:
                return error.status

        assert sorted(await asyncio.gather(leave(owner), leave(successor))) == [
            204,
            409,
        ]
        others = await workspaces.store.find_many(
            "workspace_members", workspaceId=workspace
        )
        assert len(others) == 1 and others[0]["role"] == "owner"
        owner = others[0]["userId"]
        await workspaces.store.create(
            "users", {"id": invitee, "email": "target@example.test"}
        )
        inputs = InviteMember(email="target@example.test")
        invites = await asyncio.gather(
            *(workspaces.invite(workspace, owner, inputs) for _ in range(5))
        )
        assert len({invite["id"] for invite in invites}) == 1
        invite = invites[0]

        async def accept():
            try:
                await workspaces.accept(invite["token"], invitee)
                return 200
            except ApiError as error:
                return error.status

        assert sorted(await asyncio.gather(*(accept() for _ in range(5)))) == [
            200,
            400,
            400,
            400,
            400,
        ]
        assert (await workspaces.membership(workspace, invitee))["role"] == "member"
        assert await workspaces.pending(workspace, owner) == []
        expired = await workspaces.invite(
            workspace, owner, inputs, ttl=timedelta(seconds=-1)
        )
        assert await workspaces.get_pending_invite(expired["token"]) is None
        await workspaces.delete(workspace, owner)
        assert await workspaces.get(workspace) is None
        assert await workspaces.membership(workspace, invitee) is None
        assert (
            await workspaces.store.count("workspace_invites", workspaceId=workspace)
            == 0
        )


def test_workspace_http_invites_are_single_use_and_match_the_account_email(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, WORKSPACE])
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    with TestClient(app) as client:

        def signup(username, email):
            result = client.post(
                "/api/users",
                json={
                    "username": username,
                    "email": email,
                    "password": "valid-password",
                },
            )
            assert result.status_code == 201
            token = result.json()["accessToken"]
            client.cookies.clear()
            return {"Authorization": f"Bearer {token}"}, tokens.verify(token)["userId"]

        owner, owner_id = signup("workspace-owner", "owner@example.test")
        guest, guest_id = signup("workspace-guest", "guest@example.test")
        other, _ = signup("workspace-outsider", "other@example.test")
        url = "/api/workspaces"
        assert client.get(url).status_code == 401
        created = client.post(url, headers=owner, json={"name": "Team Space"})
        assert created.status_code == 201 and created.json()["slug"] == "team-space"
        workspace = created.json()
        detail = f"{url}/{workspace['id']}"
        assert client.get(detail, headers=other).status_code == 403
        assert client.get(url, headers=other).json()["data"] == []
        assert (
            client.get(detail + "/members", headers=owner).json()["data"][0]["role"]
            == "owner"
        )
        assert (
            client.patch(detail, headers=owner, json={"name": "Updated"}).json()["name"]
            == "Updated"
        )

        invitations = detail + "/invites"
        requested = {"email": "Guest@Example.test", "role": "member"}
        assert (
            client.post(invitations, headers=other, json=requested).status_code == 403
        )
        created_invite = client.post(invitations, headers=owner, json=requested)
        assert (
            created_invite.status_code == 201
            and created_invite.headers["cache-control"] == "no-store"
        )
        invite = created_invite.json()
        assert len(client.get(invitations, headers=owner).json()["data"]) == 1
        body = {"token": invite["token"]}
        accept_url = url + "/invites/accept"
        denied = client.post(accept_url, headers=other, json=body)
        assert (
            denied.status_code == 400
            and denied.json()["errorKey"] == "workspace.error.invalidInvite"
        )
        accepted = client.post(accept_url, headers=guest, json=body)
        assert accepted.status_code == 200 and accepted.json()["role"] == "member"
        assert accepted.json()["userId"] == guest_id
        assert client.post(accept_url, headers=guest, json=body).status_code == 400
        assert client.get(invitations, headers=owner).json() == {"data": []}
        assert client.get(url, headers=guest, params={"limit": 1}).json()["total"] == 1
        assert (
            client.patch(
                detail, headers=guest, json={"name": "Guest update"}
            ).status_code
            == 403
        )

        guest_role, owner_role = (
            f"{detail}/members/{identifier}" for identifier in (guest_id, owner_id)
        )
        assert (
            client.patch(guest_role, headers=owner, json={"role": "admin"}).json()[
                "role"
            ]
            == "admin"
        )
        assert (
            client.patch(guest_role, headers=guest, json={"role": "owner"}).status_code
            == 403
        )
        assert (
            client.patch(owner_role, headers=guest, json={"role": "member"}).status_code
            == 403
        )
        cannot_leave = client.delete(owner_role, headers=owner)
        assert (
            cannot_leave.status_code == 409
            and cannot_leave.json()["errorKey"] == "workspace.error.lastOwner"
        )

        revoked = client.post(
            invitations, headers=owner, json={"email": "other@example.test"}
        ).json()
        assert (
            client.delete(f"{invitations}/{revoked['id']}", headers=owner).status_code
            == 204
        )
        assert (
            client.post(
                accept_url, headers=other, json={"token": revoked["token"]}
            ).status_code
            == 400
        )
        assert client.delete(guest_role, headers=guest).status_code == 204
        assert client.get(detail, headers=guest).status_code == 403
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(url, headers=owner).json()["data"] == []
