"""Space-scoped wiki pages with serialized hierarchy updates and search indexing."""

import logging
from asyncio import Lock
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from functools import partial
from typing import Annotated, TypedDict, Unpack
from uuid import uuid4
from weakref import WeakValueDictionary

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.request_validation import UuidString
from molecule_api.search import IndexSchema, Search
from molecule_api.session import Sessions, resource_id
from molecule_api.slug import slugify
from molecule_api.validation import validate_utf16_limit

_PAGES = "wiki_pages"
_SPACES = "wiki_spaces"
_VALIDATION_KEY = "resource.error.validationFailed"
_INDEX_FIELDS = ("title", "body", "space_id", "slug", "is_published")
_INDEX_SCHEMA: IndexSchema = {
    "fields": {
        "title": "text",
        "body": "text",
        "space_id": "keyword",
        "slug": "keyword",
        "is_published": "boolean",
    },
    "searchableFields": ["title", "body"],
    "filterableFields": ["space_id", "is_published"],
}
_SUBTREE = """WITH RECURSIVE subtree("id") AS (
    SELECT "id" FROM "wiki_pages" WHERE "id" = $1 AND "space_id" = $2
    UNION
    SELECT page."id" FROM "wiki_pages" page
    JOIN subtree ON page."parent_id" = subtree."id" WHERE page."space_id" = $2
)"""
logger = logging.getLogger(__name__)
Slug = Annotated[
    str,
    StringConstraints(
        min_length=1,
        max_length=120,
        pattern=r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
    ),
]
Title = Annotated[
    str,
    StringConstraints(min_length=1, max_length=255),
    AfterValidator(partial(validate_utf16_limit, maximum=255)),
]
Body = Annotated[
    str,
    StringConstraints(max_length=500_000),
    AfterValidator(partial(validate_utf16_limit, maximum=500_000)),
]
SearchQuery = Annotated[
    str,
    StringConstraints(min_length=1, max_length=200),
    AfterValidator(partial(validate_utf16_limit, maximum=200)),
]


def _normalize_integer(value: object) -> object:
    return int(value) if isinstance(value, float) and value.is_integer() else value


Position = Annotated[
    int, Field(ge=-(2**31), le=2**31 - 1), BeforeValidator(_normalize_integer)
]


def _uuid(value: str | None) -> str | None:
    normalized = resource_id(value)
    if value is not None and normalized is None:
        raise ValueError("Expected a resource UUID")
    return normalized


class PagePatch(BaseModel):
    model_config = ConfigDict(strict=True)
    parent_id: UuidString | None = None
    slug: Slug = ""
    title: Title = ""
    body: Body = ""
    position: Position = 0
    is_published: bool = False

    _parent_id = field_validator("parent_id")(_uuid)


class PageCreate(PagePatch):
    space_id: UuidString
    title: Title

    _space_id = field_validator("space_id")(_uuid)


class PageServicePatch(PagePatch):
    """Additional row fields available to trusted service callers."""

    space_id: UuidString = ""
    id: UuidString = ""
    created_at: datetime | str = ""
    updated_at: datetime | str = ""

    _row_ids = field_validator("space_id", "id")(_uuid)


class PageQuery(BaseModel):
    space_id: UuidString | None = None
    parent_id: UuidString | None = None
    is_published: str | list[str] | None = None
    q: SearchQuery | None = None

    _identifiers = field_validator("space_id", "parent_id")(_uuid)


class PageFilters(TypedDict, total=False):
    parent_id: str | None
    is_published: bool


def _page(row: Row) -> Row:
    return {**row, "is_published": bool(row["is_published"])}


def _missing(kind: str) -> ApiError:
    return ApiError(404, f"wiki.{kind}NotFound", f"{kind.capitalize()} not found")


class WikiPages:
    def __init__(self, store: DataStore, search: Search) -> None:
        self.store, self.search = store, search
        self._space_locks: WeakValueDictionary[str, Lock] = WeakValueDictionary()

    @asynccontextmanager
    async def _write_space(
        self, space_id: str, owner: str | None, kind: str
    ) -> AsyncIterator[None]:
        access = {"id": space_id}
        if owner is not None:
            access["owner_id"] = owner
        if getattr(self.store.database, "provider", None) == "d1":
            # D1 only offers atomic batches. Mirror the wiki router's process-local
            # serialization for hierarchy changes that depend on earlier reads.
            async with self._space_locks.setdefault(space_id, Lock()):
                if not await self.store.find_one(_SPACES, **access):
                    raise _missing(kind)
                yield
            return
        async with self.store.transaction():
            if not await self.store.find_one_for_update(_SPACES, **access):
                raise _missing(kind)
            yield

    async def accessible_space(
        self,
        space_id: str,
        user_id: str,
    ) -> Row | None:
        identifier = resource_id(space_id)
        row = await self.store.find_one(_SPACES, id=identifier) if identifier else None
        if row and (row["owner_id"] == user_id or row["is_public"]):
            return {**row, "is_public": bool(row["is_public"])}
        return None

    async def list_pages(
        self, space_id: str, **filters: Unpack[PageFilters]
    ) -> list[Row]:
        rows = await self.store.find_many(
            _PAGES,
            space_id=space_id,
            order_by=("position", "created_at", "id"),
            limit=None,
            **filters,
        )
        return [_page(row) for row in rows]

    async def get(self, page_id: str) -> Row | None:
        identifier = resource_id(page_id)
        row = await self.store.find_one(_PAGES, id=identifier) if identifier else None
        return _page(row) if row else None

    async def by_slug(self, space_id: str, slug: str) -> Row | None:
        row = await self.store.find_one(_PAGES, space_id=space_id, slug=slug)
        return _page(row) if row else None

    async def count(self, space_id: str) -> int:
        return await self.store.count(_PAGES, space_id=space_id)

    async def breadcrumbs(self, page: Row | str, max_depth: int = 10) -> list[Row]:
        current = await self.get(page) if isinstance(page, str) else page
        if current is None:
            return []
        seen = set()
        trail: list[Row] = []
        space_id = current["space_id"]
        while current and current["id"] not in seen and len(trail) < max_depth:
            seen.add(current["id"])
            trail.append({key: current[key] for key in ("id", "slug", "title")})
            parent = current["parent_id"]
            current = (
                await self.store.find_one(_PAGES, id=parent, space_id=space_id)
                if parent
                else None
            )
        return list(reversed(trail))

    async def _validate_parent(
        self,
        space_id: str,
        parent_id: str | None,
        page_id: str | None = None,
    ) -> None:
        seen = {page_id} if page_id is not None else set()
        while parent_id:
            if parent_id in seen:
                raise ApiError(
                    400, "resource.error.invalidPageParent", "Invalid wiki page parent"
                )
            seen.add(parent_id)
            parent = await self.store.find_one(_PAGES, id=parent_id, space_id=space_id)
            if not parent:
                raise ApiError(
                    400, "resource.error.invalidPageParent", "Invalid wiki page parent"
                )
            parent_id = parent["parent_id"]

    async def _validate_slug(self, space_id: str, slug: str, page_id: str) -> None:
        existing = await self.by_slug(space_id, slug)
        if existing and existing["id"] != page_id:
            raise ApiError(
                409, "resource.error.pageSlugConflict", "A page already uses this slug"
            )

    async def _index(self, page: Row) -> None:
        if not self.search.has_provider():
            return
        try:
            await self.search.create_index(_PAGES, _INDEX_SCHEMA)
            await self.search.index(
                _PAGES, page["id"], {name: page[name] for name in _INDEX_FIELDS}
            )
        except Exception:  # noqa: BLE001 - database writes are authoritative
            logger.debug("Wiki search indexing failed")

    async def create(self, data: PageCreate, owner: str | None = None) -> Row:
        page_id, slug = str(uuid4()), data.slug or slugify(data.title, max_length=120)
        async with self._write_space(data.space_id, owner, "space"):
            await self._validate_slug(data.space_id, slug, page_id)
            await self._validate_parent(data.space_id, data.parent_id)
            row = await self.store.create(
                _PAGES, {**data.model_dump(), "id": page_id, "slug": slug}
            )
        page = _page(row)
        await self._index(page)
        return page

    async def update(
        self, page: Row | str, data: PagePatch, owner: str | None = None
    ) -> Row | None:
        page = await self.get(page) if isinstance(page, str) else page
        if page is None:
            return None
        space_id, page_id = page["space_id"], page["id"]
        changes = data.model_dump(exclude_unset=True)
        async with self._write_space(space_id, owner, "page"):
            current = await self.store.find_one(_PAGES, id=page_id, space_id=space_id)
            if current is None:
                if owner is not None:
                    raise _missing("page")
                return None
            target_space = changes.get("space_id", space_id)
            if "parent_id" in changes or "space_id" in changes:
                await self._validate_parent(
                    target_space, changes.get("parent_id", current["parent_id"]), page_id
                )
            if "slug" in changes or "space_id" in changes:
                await self._validate_slug(
                    target_space, changes.get("slug", current["slug"]), page_id
                )
            row = await self.store.update(
                _PAGES,
                {"updated_at": datetime.now(UTC), **changes},
                id=page_id,
                space_id=space_id,
            )
            if row is None:
                if owner is not None:
                    raise _missing("page")
                return None
        updated = _page(row)
        await self._index(updated)
        return updated

    async def delete(self, page: Row | str, owner: str | None = None) -> bool:
        page = await self.get(page) if isinstance(page, str) else page
        if page is None:
            return True
        space_id, page_id = page["space_id"], page["id"]
        async with self._write_space(space_id, owner, "page"):
            children = await self.store.database.query(
                f'{_SUBTREE} SELECT "id" FROM subtree', (page_id, space_id)
            )
            # Legacy schemas may have permitted a foreign-space child.
            await self.store.database.query(
                f'{_SUBTREE} UPDATE "wiki_pages" SET "parent_id" = NULL '
                'WHERE "space_id" <> $2 AND "parent_id" IN (SELECT "id" FROM subtree)',
                (page_id, space_id),
            )
            await self.store.delete(_PAGES, id=page_id, space_id=space_id)
        if self.search.has_provider():
            for child in children.rows:
                try:
                    await self.search.delete_document(_PAGES, child["id"])
                except Exception:  # noqa: BLE001 - index cleanup is best-effort
                    logger.debug("Wiki search deletion failed")
        return True


class WikiPageRoutes:
    def __init__(self, service: WikiPages, sessions: Sessions) -> None:
        self.service, self.sessions = service, sessions

    def router(self, *, prefix: str = "/pages") -> APIRouter:
        router = APIRouter(prefix=prefix)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"])
        router.add_api_route(
            "/by-slug/{space_id}/{slug}", self.by_slug, methods=["GET"]
        )
        router.add_api_route(
            "/{page_id}/breadcrumbs", self.breadcrumbs, methods=["GET"]
        )
        router.add_api_route("/{page_id}", self.read, methods=["GET"])
        router.add_api_route("/{page_id}", self.update, methods=["PUT"])
        router.add_api_route("/{page_id}", self.delete, methods=["DELETE"])
        return router

    async def _page(self, page_id: str, user: str) -> Row:
        page = await self.service.get(page_id)
        if page is None or not await self.service.accessible_space(
            page["space_id"], user
        ):
            raise _missing("page")
        return page

    async def list(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        raw = {}
        for name in request.query_params:
            values = request.query_params.getlist(name)
            raw[name] = values[0] if len(values) == 1 else values
        try:
            query = PageQuery.model_validate(raw)
        except ValidationError as error:
            raise ApiError(400, _VALIDATION_KEY, "Invalid wiki page query") from error
        if not query.space_id:
            raise ApiError(400, "wiki.spaceIdRequired", "space_id is required")
        if not await self.service.accessible_space(query.space_id, session.user_id):
            raise _missing("space")
        filters: PageFilters = {}
        if "parent_id" in query.model_fields_set:
            filters["parent_id"] = query.parent_id
        if query.is_published is not None:
            # The upstream query uses z.coerce.boolean, which tests string truthiness.
            filters["is_published"] = bool(query.is_published)
        return json_response(await self.service.list_pages(query.space_id, **filters))

    async def by_slug(self, request: Request, space_id: str, slug: str) -> Response:
        session = await self.sessions.authenticate(request)
        space = await self.service.accessible_space(space_id, session.user_id)
        if space is None:
            raise _missing("space")
        page = await self.service.by_slug(space["id"], slug)
        if page is None:
            raise _missing("page")
        return json_response(page)

    async def read(self, request: Request, page_id: str) -> Response:
        session = await self.sessions.authenticate(request)
        return json_response(await self._page(page_id, session.user_id))

    async def breadcrumbs(self, request: Request, page_id: str) -> Response:
        session = await self.sessions.authenticate(request)
        page = await self._page(page_id, session.user_id)
        return json_response(await self.service.breadcrumbs(page))

    async def create(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            PageCreate,
            validation_key=_VALIDATION_KEY,
            message="Invalid wiki page",
            report_fields=True,
        )
        return json_response(await self.service.create(data, session.user_id), 201)

    async def update(self, request: Request, page_id: str) -> Response:
        session = await self.sessions.authenticate(request)
        page = await self._page(page_id, session.user_id)
        data = await parse_resource_input(
            request,
            PagePatch,
            validation_key=_VALIDATION_KEY,
            message="Invalid wiki page update",
            report_fields=True,
        )
        return json_response(await self.service.update(page, data, session.user_id))

    async def delete(self, request: Request, page_id: str) -> Response:
        session = await self.sessions.authenticate(request)
        page = await self._page(page_id, session.user_id)
        await self.service.delete(page, session.user_id)
        return Response(status_code=204)
