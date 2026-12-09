"""Polymorphic ACL grants and revocable public sharing links."""

import secrets
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Annotated, Literal, TypedDict, cast
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    StringConstraints,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import OwnershipResolvers, ResourceOwnership
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions, resource_id

_SHARES = "resource-shares"
_LINKS = "resource-share-links"
_VALIDATION_KEY = "share.error.validationFailed"
type Role = Literal["viewer", "commenter", "editor", "owner"]
type PrincipalType = Literal["user", "team", "public"]
ROLES: tuple[Role, ...] = ("viewer", "commenter", "editor", "owner")
PRINCIPAL_TYPES: tuple[PrincipalType, ...] = ("user", "team", "public")
_RANK = {role: index for index, role in enumerate(ROLES)}
ResourceText = Annotated[str, StringConstraints(min_length=1, max_length=255)]


def compare_roles(a: Role, b: Role) -> int:
    return _RANK[a] - _RANK[b]


def role_satisfies(role: Role, required: Role) -> bool:
    return compare_roles(role, required) >= 0


def is_expired(timestamp: datetime | str | None, now: datetime | None = None) -> bool:
    if not timestamp:
        return False
    try:
        stamp = (
            datetime.fromisoformat(timestamp)
            if isinstance(timestamp, str)
            else timestamp
        )
    except ValueError:
        return True
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=UTC)
    return stamp <= (now or datetime.now(UTC))


def generate_slug() -> str:
    return secrets.token_hex(16)


class ShareLinkInput(BaseModel):
    model_config = ConfigDict(strict=True)
    resourceType: ResourceText
    resourceId: ResourceText
    role: Role
    expiresAt: AwareDatetime | None = None


class ShareGrantInput(ShareLinkInput):
    principalType: PrincipalType
    principalId: ResourceText


class SharePatch(BaseModel):
    model_config = ConfigDict(strict=True)
    role: Role | None = None
    expiresAt: AwareDatetime | None = None

    @field_validator("role")
    @classmethod
    def check_role(cls, value: Role | None) -> Role:
        if value is None:
            raise ValueError("A share role is required")
        return value


class ShareFilters(TypedDict, total=False):
    principalType: PrincipalType


class Shares:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def grant(self, data: ShareGrantInput, granted_by: str | None = None) -> Row:
        result = await self.store.database.query(
            """INSERT INTO "resource-shares" (
                   "id", "resourceType", "resourceId", "principalType", "principalId", "role", "grantedBy", "expiresAt"
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
               ON CONFLICT ("resourceType", "resourceId", "principalType", "principalId")
               DO UPDATE SET "role" = excluded."role", "expiresAt" = excluded."expiresAt"
               RETURNING *""",
            [
                str(uuid4()),
                data.resourceType,
                data.resourceId,
                data.principalType,
                data.principalId,
                data.role,
                granted_by,
                data.expiresAt,
            ],
        )
        return result.rows[0]

    async def get(self, grant_id: str) -> Row | None:
        return await self.store.find_one(_SHARES, id=grant_id)

    async def update(self, grant_id: str, patch: SharePatch) -> Row | None:
        return await self.store.update(
            _SHARES, patch.model_dump(exclude_unset=True), id=grant_id
        )

    async def revoke(
        self,
        resource_type: str,
        parent_id: str,
        principal_type: PrincipalType,
        principal: str,
    ) -> bool:
        return bool(
            await self.store.delete(
                _SHARES,
                resourceType=resource_type,
                resourceId=parent_id,
                principalType=principal_type,
                principalId=principal,
            )
        )

    async def revoke_by_id(self, grant_id: str) -> bool:
        return bool(await self.store.delete(_SHARES, id=grant_id))

    async def page(
        self,
        resource_type: str,
        parent_id: str,
        *,
        principal_type: PrincipalType | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> Row:
        filters: ShareFilters = (
            {"principalType": principal_type} if principal_type else {}
        )
        rows = await self.store.find_many(
            _SHARES,
            resourceType=resource_type,
            resourceId=parent_id,
            order_by=(("createdAt", True), "id"),
            limit=limit,
            offset=offset,
            **filters,
        )
        total = await self.store.count(
            _SHARES, resourceType=resource_type, resourceId=parent_id, **filters
        )
        return {"data": rows, "total": total, "limit": limit, "offset": offset}

    async def for_user(self, user_id: str) -> list[Row]:
        rows = await self.store.find_many(
            _SHARES,
            principalType="user",
            principalId=user_id,
            limit=None,
        )
        now = datetime.now(UTC)
        return [row for row in rows if not is_expired(row["expiresAt"], now)]

    async def principal_role(
        self,
        resource_type: str,
        parent_id: str,
        principal_type: PrincipalType,
        principal: str,
    ) -> Role | None:
        row = await self.store.find_one(
            _SHARES,
            resourceType=resource_type,
            resourceId=parent_id,
            principalType=principal_type,
            principalId=principal,
        )
        return row["role"] if row and not is_expired(row["expiresAt"]) else None

    async def effective_role(
        self,
        resource_type: str,
        parent_id: str,
        user_id: str | None,
        team_ids: Sequence[str] = (),
    ) -> Role | None:
        values: list[object] = [resource_type, parent_id]
        scopes = ["(\"principalType\" = 'public' AND \"principalId\" = '*')"]
        if user_id:
            values.append(user_id)
            scopes.append(
                f"""("principalType" = 'user' AND "principalId" = ${len(values)})"""
            )
        if team_ids:
            unique_teams = tuple(dict.fromkeys(team_ids))
            placeholders = ", ".join(
                f"${index}"
                for index in range(len(values) + 1, len(values) + len(unique_teams) + 1)
            )
            scopes.append(
                f"""("principalType" = 'team' AND "principalId" IN ({placeholders}))"""
            )
            values.extend(unique_teams)
        result = await self.store.database.query(
            f"""SELECT "role", "expiresAt" FROM "resource-shares"
                WHERE "resourceType" = $1 AND "resourceId" = $2 AND ({" OR ".join(scopes)})""",
            values,
        )
        now = datetime.now(UTC)
        candidates = [
            cast(Role, row["role"])
            for row in result.rows
            if not is_expired(row["expiresAt"], now)
        ]
        return max(candidates, key=_RANK.__getitem__, default=None)

    async def can_access(
        self,
        resource_type: str,
        parent_id: str,
        required: Role,
        user_id: str | None,
        team_ids: Sequence[str] = (),
    ) -> bool:
        role = await self.effective_role(resource_type, parent_id, user_id, team_ids)
        return role is not None and role_satisfies(role, required)

    async def create_link(
        self, data: ShareLinkInput, created_by: str | None = None
    ) -> Row:
        return await self.store.create(
            _LINKS,
            {
                "id": str(uuid4()),
                **data.model_dump(),
                "createdBy": created_by,
                "slug": generate_slug(),
            },
        )

    async def get_link(self, link_id: str) -> Row | None:
        return await self.store.find_one(_LINKS, id=link_id)

    async def list_links(self, resource_type: str, parent_id: str) -> list[Row]:
        return await self.store.find_many(
            _LINKS,
            resourceType=resource_type,
            resourceId=parent_id,
            order_by=(("createdAt", True), "id"),
            limit=None,
        )

    async def revoke_link(self, link_id: str) -> Row | None:
        row = await self.store.update(
            _LINKS,
            {"revokedAt": datetime.now(UTC)},
            id=link_id,
            revokedAt=None,
        )
        return row or await self.get_link(link_id)

    async def resolve_link(self, slug: str) -> Row | None:
        row = await self.store.find_one(_LINKS, slug=slug, revokedAt=None)
        return row if row and not is_expired(row["expiresAt"]) else None


def _not_found(
    *, link: bool = False, headers: dict[str, str] | None = None
) -> ApiError:
    key = "linkNotFound" if link else "notFound"
    message = "Share link not found" if link else "Share not found"
    return ApiError(404, f"share.error.{key}", message, headers=headers)


def _no_store(data: object, status: int = 200) -> Response:
    response = json_response(data, status)
    response.headers["Cache-Control"] = "no-store"
    return response


class ShareRoutes:
    def __init__(
        self,
        shares: Shares,
        sessions: Sessions,
        owners: OwnershipResolvers,
        rate_limit: RateLimitProvider | None,
    ) -> None:
        self.shares, self.sessions, self.owners, self.rate_limit = (
            shares,
            sessions,
            owners,
            rate_limit,
        )

    def router(self, *, allow_mutations: bool = False) -> APIRouter:
        router = APIRouter()
        router.add_api_route(
            "/resource-shares/{resourceType}/{resourceId}", self.list, methods=["GET"]
        )
        router.add_api_route(
            "/resource-shares/{resourceType}/{resourceId}/role",
            self.role,
            methods=["GET"],
        )
        router.add_api_route(
            "/resource-share-links/resolve/{slug}", self.resolve, methods=["GET"]
        )
        router.add_api_route(
            "/resource-share-links/{resourceType}/{resourceId}",
            self.links,
            methods=["GET"],
        )
        if allow_mutations:
            router.add_api_route(
                "/resource-shares", self.grant, methods=["POST"], status_code=201
            )
            router.add_api_route(
                "/resource-shares/{id}", self.update, methods=["PATCH"]
            )
            router.add_api_route(
                "/resource-shares/{id}",
                self.delete,
                methods=["DELETE"],
                status_code=204,
            )
            router.add_api_route(
                "/resource-share-links",
                self.create_link,
                methods=["POST"],
                status_code=201,
            )
            router.add_api_route(
                "/resource-share-links/{id}/revoke", self.revoke_link, methods=["POST"]
            )
        return router

    async def _authorize(
        self, user_id: str, resource_type: str, parent_id: str
    ) -> None:
        if not await self.owners.allows(
            ResourceOwnership(resource_type, parent_id, user_id)
        ):
            raise ApiError(
                403,
                "share.error.forbidden",
                "You do not have permission to manage shares on this resource",
            )

    async def list(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        session = await self.sessions.authenticate(request)
        await self._authorize(session.user_id, resourceType, resourceId)
        value = request.query_params.get("principalType")
        principal = cast(PrincipalType, value) if value in PRINCIPAL_TYPES else None
        return _no_store(
            await self.shares.page(
                resourceType,
                resourceId,
                principal_type=principal,
                **resource_pagination(request, default_limit=50),
            )
        )

    async def role(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        session = await self.sessions.authenticate(request)
        memberships = session.claims.get("teamIds")
        teams = (
            [value for value in memberships if isinstance(value, str)]
            if isinstance(memberships, list)
            else []
        )
        role = await self.shares.effective_role(
            resourceType, resourceId, session.user_id, teams
        )
        return _no_store({"role": role})

    async def links(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        session = await self.sessions.authenticate(request)
        await self._authorize(session.user_id, resourceType, resourceId)
        return _no_store({"data": await self.shares.list_links(resourceType, resourceId)})

    async def resolve(self, slug: str, request: Request) -> Response:
        headers = await resource_rate_limit(
            self.rate_limit, "share:resolve-link", request, None, no_store=True
        )
        link = await self.shares.resolve_link(slug)
        if not link:
            raise _not_found(link=True, headers=headers)
        response = json_response(link)
        response.headers.update(headers)
        return response

    async def grant(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            ShareGrantInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid share grant",
        )
        await self._authorize(session.user_id, data.resourceType, data.resourceId)
        return _no_store(await self.shares.grant(data, session.user_id), 201)

    async def update(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        patch = await parse_resource_input(
            request,
            SharePatch,
            validation_key=_VALIDATION_KEY,
            message="Invalid share grant update",
        )
        normalized = resource_id(id)
        old = await self.shares.get(normalized) if normalized else None
        if not old:
            raise _not_found()
        await self._authorize(session.user_id, old["resourceType"], old["resourceId"])
        updated = await self.shares.update(old["id"], patch)
        if not updated:
            raise _not_found()
        return _no_store(updated)

    async def delete(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        normalized = resource_id(id)
        old = await self.shares.get(normalized) if normalized else None
        if not old:
            raise _not_found()
        await self._authorize(session.user_id, old["resourceType"], old["resourceId"])
        await self.shares.revoke_by_id(old["id"])
        return Response(status_code=204)

    async def create_link(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            ShareLinkInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid share link",
        )
        await self._authorize(session.user_id, data.resourceType, data.resourceId)
        return _no_store(await self.shares.create_link(data, session.user_id), 201)

    async def revoke_link(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        normalized = resource_id(id)
        old = await self.shares.get_link(normalized) if normalized else None
        if not old:
            raise _not_found(link=True)
        await self._authorize(session.user_id, old["resourceType"], old["resourceId"])
        row = await self.shares.revoke_link(old["id"])
        if not row:
            raise _not_found(link=True)
        return _no_store(row)
