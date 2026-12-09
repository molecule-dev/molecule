"""Workspace membership, role administration, and account-bound invitations."""

import re
import secrets
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Session, Sessions, resource_id
from molecule_api.slug import slugify, unique_slug_in_table

_WORKSPACES = "workspaces"
_MEMBERS = "workspace_members"
_INVITES = "workspace_invites"
_VALIDATION_KEY = "workspace.error.validationFailed"
_TTL = timedelta(days=7)
type WorkspaceRole = Literal["member", "admin", "owner"]
_ORDER = {"member": 0, "admin": 1, "owner": 2}
WorkspaceName = Annotated[str, StringConstraints(min_length=1, max_length=255)]
WorkspaceSlug = Annotated[
    str, StringConstraints(min_length=1, max_length=255, pattern=r"^[a-z0-9-]+$")
]
InviteToken = Annotated[str, StringConstraints(min_length=1, max_length=128)]


def workspace_slug(name: str) -> str:
    return slugify(name, max_length=255)


def role_at_least(actual: WorkspaceRole, required: WorkspaceRole) -> bool:
    return _ORDER.get(actual, -1) >= _ORDER[required]


def _ensure_can_grant(
    actor: WorkspaceRole,
    target: WorkspaceRole,
    message: str = "Cannot assign a role higher than your own",
) -> None:
    if not role_at_least(actor, target):
        raise ApiError(
            403,
            "workspace.error.cannotGrantHigherRole",
            message,
        )


def generate_invite_token() -> str:
    return secrets.token_hex(32)


def _active_invite(row: Row | None, now: datetime | None = None) -> bool:
    if not row or row["acceptedAt"] is not None:
        return False
    stamp = row["expiresAt"]
    try:
        expires = datetime.fromisoformat(stamp) if isinstance(stamp, str) else stamp
    except ValueError:
        return False
    if not isinstance(expires, datetime):
        return False
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=UTC)
    return expires > (now or datetime.now(UTC))


def _invalid_invite() -> ApiError:
    return ApiError(400, "workspace.error.invalidInvite", "Invalid or expired invite")


class CreateWorkspace(BaseModel):
    model_config = ConfigDict(strict=True)
    name: WorkspaceName
    slug: WorkspaceSlug | None = None

    @field_validator("slug")
    @classmethod
    def require_slug_if_present(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("Workspace slug must be a string")
        return value


class UpdateWorkspace(BaseModel):
    model_config = ConfigDict(strict=True)
    name: WorkspaceName | None = None
    slug: WorkspaceSlug | None = None

    @field_validator("name", "slug")
    @classmethod
    def require_strings(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("Workspace name and slug must be strings when supplied")
        return value


class InviteMember(BaseModel):
    model_config = ConfigDict(strict=True)
    email: WorkspaceName
    role: WorkspaceRole = "member"

    @field_validator("email")
    @classmethod
    def validate_email(cls, value: str) -> str:
        if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value):
            raise ValueError("Invalid email address")
        return value


class AcceptInvite(BaseModel):
    model_config = ConfigDict(strict=True)
    token: InviteToken


class UpdateRole(BaseModel):
    model_config = ConfigDict(strict=True)
    role: WorkspaceRole


class Workspaces:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def create(self, owner_id: str, data: CreateWorkspace) -> Row:
        async with self.store.transaction():
            await self.store.lock_key("molecule-workspaces:slug")
            slug = data.slug
            if slug:
                await self._require_slug_available(slug)
            else:
                base = workspace_slug(data.name)
                slug = (
                    base
                    if base and not await self.store.find_one(_WORKSPACES, slug=base)
                    else await unique_slug_in_table(
                        self.store, _WORKSPACES, "slug", data.name, max_length=242
                    )
                )
            row = await self.store.create(
                _WORKSPACES,
                {
                    "id": str(uuid4()),
                    "ownerId": owner_id,
                    "name": data.name,
                    "slug": slug,
                },
            )
            await self.store.create(
                _MEMBERS,
                {"workspaceId": row["id"], "userId": owner_id, "role": "owner"},
            )
            return row

    async def _require_slug_available(
        self, slug: str, workspace_id: str | None = None
    ) -> None:
        existing = await self.store.find_one(_WORKSPACES, slug=slug)
        if existing and existing["id"] != workspace_id:
            raise ApiError(
                409, "workspace.error.slugTaken", "Workspace slug already in use"
            )

    async def get(self, workspace_id: str) -> Row | None:
        return await self.store.find_one(_WORKSPACES, id=workspace_id, deletedAt=None)

    async def _lock_active(self, workspace_id: str) -> Row | None:
        return await self.store.find_one_for_update(
            _WORKSPACES, id=workspace_id, deletedAt=None
        )

    async def _manage(
        self, workspace_id: str, user_id: str, minimum: WorkspaceRole
    ) -> Row:
        if await self._lock_active(workspace_id) is None:
            raise ApiError(
                403, "workspace.error.notAMember", "Not a member of this workspace"
            )
        return await self.require_member(workspace_id, user_id, minimum)

    async def update(
        self, workspace_id: str, user_id: str, patch: UpdateWorkspace
    ) -> Row:
        async with self.store.transaction():
            await self._manage(workspace_id, user_id, "admin")
            if patch.slug:
                await self.store.lock_key("molecule-workspaces:slug")
                await self._require_slug_available(patch.slug, workspace_id)
            row = await self.store.update(
                _WORKSPACES, patch.model_dump(exclude_unset=True), id=workspace_id
            )
            if row is None:
                raise RuntimeError("Workspace disappeared during update")
            return row

    async def delete(self, workspace_id: str, user_id: str) -> None:
        async with self.store.transaction():
            await self._manage(workspace_id, user_id, "owner")
            await self.store.update(
                _WORKSPACES, {"deletedAt": datetime.now(UTC)}, id=workspace_id
            )
            await self.store.delete(_MEMBERS, workspaceId=workspace_id)
            await self.store.delete(_INVITES, workspaceId=workspace_id)

    async def page(self, user_id: str, *, limit: int = 20, offset: int = 0) -> Row:
        result = await self.store.database.query(
            '''WITH visible AS (
                   SELECT workspace.* FROM "workspaces" workspace JOIN "workspace_members" member
                   ON workspace."id" = member."workspaceId"
                   WHERE workspace."deletedAt" IS NULL AND member."userId" = $1
               ), total AS (SELECT COUNT(*) AS total FROM visible),
               page AS (SELECT * FROM visible ORDER BY "createdAt" DESC, "id" LIMIT $2 OFFSET $3)
               SELECT total.total, page.* FROM total LEFT JOIN page ON TRUE ORDER BY page."createdAt" DESC, page."id"''',
            [user_id, limit, offset],
        )
        total = result.rows[0]["total"]
        data = [
            {key: value for key, value in row.items() if key != "total"}
            for row in result.rows
            if row["id"] is not None
        ]
        return {"data": data, "total": total, "limit": limit, "offset": offset}

    async def membership(self, workspace_id: str, user_id: str) -> Row | None:
        return await self.store.find_one(
            _MEMBERS, workspaceId=workspace_id, userId=user_id
        )

    async def require_member(
        self,
        workspace_id: str,
        user_id: str,
        minimum: WorkspaceRole = "member",
    ) -> Row:
        member = await self.membership(workspace_id, user_id)
        if not member:
            raise ApiError(
                403, "workspace.error.notAMember", "Not a member of this workspace"
            )
        if not role_at_least(member["role"], minimum):
            raise ApiError(
                403,
                "workspace.error.insufficientRole",
                "Insufficient role for this workspace",
            )
        return member

    async def members(self, workspace_id: str, user_id: str) -> list[Row]:
        await self.require_member(workspace_id, user_id)
        return await self.store.find_many(
            _MEMBERS,
            workspaceId=workspace_id,
            order_by=("joinedAt", "userId"),
            limit=None,
        )

    async def _keep_owner(
        self, workspace_id: str, member: Row, new_role: WorkspaceRole | None
    ) -> None:
        if (
            member["role"] == "owner"
            and new_role != "owner"
            and await self.store.count(_MEMBERS, workspaceId=workspace_id, role="owner")
            <= 1
        ):
            raise ApiError(
                409,
                "workspace.error.lastOwner",
                "Cannot remove the last owner"
                if new_role is None
                else "Cannot demote the last owner",
            )

    async def update_role(
        self, workspace_id: str, actor_id: str, member_id: str, new_role: WorkspaceRole
    ) -> Row:
        async with self.store.transaction():
            actor = await self._manage(workspace_id, actor_id, "admin")
            _ensure_can_grant(actor["role"], new_role)
            member = await self.require_member(workspace_id, member_id)
            _ensure_can_grant(actor["role"], member["role"])
            await self._keep_owner(workspace_id, member, new_role)
            updated = await self.store.update(
                _MEMBERS, {"role": new_role}, workspaceId=workspace_id, userId=member_id
            )
            if updated is None:
                raise RuntimeError(
                    "Workspace membership disappeared during role update"
                )
            return updated

    async def remove(self, workspace_id: str, actor_id: str, member_id: str) -> None:
        async with self.store.transaction():
            actor = await self._manage(
                workspace_id, actor_id, "member" if actor_id == member_id else "admin"
            )
            member = await self.membership(workspace_id, member_id)
            if member:
                _ensure_can_grant(actor["role"], member["role"])
                await self._keep_owner(workspace_id, member, None)
                await self.store.delete(
                    _MEMBERS, workspaceId=workspace_id, userId=member_id
                )

    async def invite(
        self,
        workspace_id: str,
        actor_id: str,
        data: InviteMember,
        *,
        ttl: timedelta = _TTL,
    ) -> Row:
        async with self.store.transaction():
            actor = await self._manage(workspace_id, actor_id, "admin")
            message = "Cannot invite with a role higher than your own"
            _ensure_can_grant(actor["role"], data.role, message)
            now = datetime.now(UTC)
            rows = await self.store.database.query(
                """SELECT * FROM "workspace_invites" WHERE "workspaceId" = $1 AND LOWER("email") = $2
                   AND "acceptedAt" IS NULL AND "expiresAt" > $3 ORDER BY "createdAt" DESC, "id" LIMIT 1""",
                [workspace_id, data.email.lower(), now],
            )
            if rows.rows:
                existing = rows.rows[0]
                _ensure_can_grant(actor["role"], existing["role"], message)
                return existing
            return await self.store.create(
                _INVITES,
                {
                    "id": str(uuid4()),
                    "workspaceId": workspace_id,
                    "email": data.email,
                    "role": data.role,
                    "expiresAt": now + ttl,
                    "token": generate_invite_token(),
                },
            )

    async def get_pending_invite(self, token: str) -> Row | None:
        invite = await self.store.find_one(_INVITES, token=token)
        return invite if _active_invite(invite) else None

    async def accept(self, token: str, user_id: str) -> Row:
        async with self.store.transaction():
            invite = await self.get_pending_invite(token)
            if not invite:
                raise _invalid_invite()
            workspace_id = invite["workspaceId"]
            if await self._lock_active(workspace_id) is None:
                raise _invalid_invite()
            account = await self.store.find_one("users", id=user_id)
            if (
                not account
                or not account["email"]
                or account["email"].strip().lower() != invite["email"].strip().lower()
            ):
                raise _invalid_invite()
            now = datetime.now(UTC)
            claimed = await self.store.database.query(
                '''UPDATE "workspace_invites" SET "acceptedAt" = $1
                   WHERE "id" = $2 AND "acceptedAt" IS NULL AND "expiresAt" > $1 RETURNING "role"''',
                [now, invite["id"]],
            )
            if not claimed.rows:
                raise _invalid_invite()
            await self.store.update(_WORKSPACES, {"updatedAt": now}, id=workspace_id)
            return await self.store.create(
                _MEMBERS,
                {
                    "workspaceId": workspace_id,
                    "userId": user_id,
                    "role": claimed.rows[0]["role"],
                },
                unique=("workspaceId", "userId"),
            )

    async def pending(self, workspace_id: str, actor_id: str) -> list[Row]:
        actor = await self.require_member(workspace_id, actor_id, "admin")
        rows = await self.store.find_many(
            _INVITES,
            workspaceId=workspace_id,
            acceptedAt=None,
            order_by=(("createdAt", True), "id"),
            limit=None,
        )
        now = datetime.now(UTC)
        return [
            row
            for row in rows
            if _active_invite(row, now) and role_at_least(actor["role"], row["role"])
        ]

    async def revoke_invite(
        self, workspace_id: str, actor_id: str, invite_id: str
    ) -> None:
        async with self.store.transaction():
            actor = await self._manage(workspace_id, actor_id, "admin")
            invite = await self.store.find_one(
                _INVITES, id=invite_id, workspaceId=workspace_id
            )
            if invite:
                _ensure_can_grant(actor["role"], invite["role"])
                await self.store.delete(
                    _INVITES, id=invite_id, workspaceId=workspace_id
                )


class WorkspaceRoutes:
    def __init__(
        self,
        workspaces: Workspaces,
        sessions: Sessions,
        limiter: RateLimitProvider | None,
    ) -> None:
        self.workspaces, self.sessions, self.limiter = workspaces, sessions, limiter

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/workspaces")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/invites/accept", self.accept, methods=["POST"])
        router.add_api_route("/{id}", self.read, methods=["GET"])
        router.add_api_route("/{id}", self.update, methods=["PATCH"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"], status_code=204)
        router.add_api_route("/{id}/members", self.members, methods=["GET"])
        router.add_api_route("/{id}/members/{userId}", self.role, methods=["PATCH"])
        router.add_api_route(
            "/{id}/members/{userId}", self.remove, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/{id}/invites", self.invite, methods=["POST"], status_code=201
        )
        router.add_api_route("/{id}/invites", self.invites, methods=["GET"])
        router.add_api_route(
            "/{id}/invites/{inviteId}", self.revoke, methods=["DELETE"], status_code=204
        )
        return router

    async def _subject(self, request: Request, identifier: str) -> tuple[Session, str]:
        session = await self.sessions.authenticate(request)
        return session, self._id(identifier)

    @staticmethod
    def _id(identifier: str) -> str:
        normalized = resource_id(identifier)
        if not normalized:
            raise ApiError(
                400, "workspace.error.missingId", "A workspace resource ID is required"
            )
        return normalized

    async def create(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            CreateWorkspace,
            validation_key=_VALIDATION_KEY,
            message="Invalid workspace",
        )
        return json_response(await self.workspaces.create(session.user_id, data), 201)

    async def list(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        return json_response(
            await self.workspaces.page(session.user_id, **resource_pagination(request))
        )

    async def read(self, id: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        await self.workspaces.require_member(workspace, session.user_id)
        row = await self.workspaces.get(workspace)
        if row is None:
            raise ApiError(404, "workspace.error.notFound", "Workspace not found")
        return json_response(row)

    async def update(self, id: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        patch = await parse_resource_input(
            request,
            UpdateWorkspace,
            validation_key=_VALIDATION_KEY,
            message="Invalid workspace update",
        )
        return json_response(
            await self.workspaces.update(workspace, session.user_id, patch)
        )

    async def delete(self, id: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        await self.workspaces.delete(workspace, session.user_id)
        return Response(status_code=204)

    async def members(self, id: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        return json_response(
            {"data": await self.workspaces.members(workspace, session.user_id)}
        )

    async def role(self, id: str, userId: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        member = self._id(userId)
        data = await parse_resource_input(
            request,
            UpdateRole,
            validation_key=_VALIDATION_KEY,
            message="Invalid workspace role",
        )
        return json_response(
            await self.workspaces.update_role(
                workspace, session.user_id, member, data.role
            )
        )

    async def remove(self, id: str, userId: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        await self.workspaces.remove(workspace, session.user_id, self._id(userId))
        return Response(status_code=204)

    async def invite(self, id: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        headers = await resource_rate_limit(
            self.limiter,
            "workspace:create-invite",
            request,
            session.user_id,
            no_store=True,
        )
        try:
            data = await parse_resource_input(
                request,
                InviteMember,
                validation_key=_VALIDATION_KEY,
                message="Invalid workspace invitation",
            )
            row = await self.workspaces.invite(workspace, session.user_id, data)
        except ApiError as error:
            error.headers = {**headers, **(error.headers or {})}
            if error.key in {
                "workspace.error.notAMember",
                "workspace.error.insufficientRole",
            }:
                raise ApiError(
                    error.status,
                    error.key,
                    "Insufficient role to invite members",
                    headers=error.headers,
                ) from error
            raise
        response = json_response(row, 201)
        response.headers.update(headers)
        return response

    async def invites(self, id: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        response = json_response(
            {"data": await self.workspaces.pending(workspace, session.user_id)}
        )
        response.headers["Cache-Control"] = "no-store"
        return response

    async def revoke(self, id: str, inviteId: str, request: Request) -> Response:
        session, workspace = await self._subject(request, id)
        await self.workspaces.revoke_invite(
            workspace, session.user_id, self._id(inviteId)
        )
        return Response(status_code=204)

    async def accept(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        headers = await resource_rate_limit(
            self.limiter,
            "workspace:accept-invite",
            request,
            session.user_id,
            no_store=True,
        )
        try:
            data = await parse_resource_input(
                request,
                AcceptInvite,
                validation_key="workspace.error.invalidInvite",
                message="Invalid or expired invitation",
            )
            membership = await self.workspaces.accept(data.token, session.user_id)
        except ApiError as error:
            error.headers = {**headers, **(error.headers or {})}
            raise
        response = json_response(membership)
        response.headers.update(headers)
        return response
