"""Article CRUD with publication visibility, author ownership, and ordered tags."""

import json
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, BeforeValidator, Field, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.js_values import js_decimal_prefix, js_optional_decimal_prefix, js_trim
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import ResourceAccess
from molecule_api.resources.article_search import ArticleSearch
from molecule_api.resources.article_store import ArticleStore
from molecule_api.resources.comment_service import Comments
from molecule_api.resources.reactions import ReactionAccessError, Reactions
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions, resource_id, unauthorized
from molecule_api.slug import unique_slug

_RESERVED_SLUGS = {"feed", "tags"}
ARTICLE_RESOURCE_TYPE = "article"
FAVORITE_REACTION = "favorite"


def _trim(value: object) -> object:
    return js_trim(value) if isinstance(value, str) else value


Title = Annotated[str, StringConstraints(min_length=1, max_length=300), BeforeValidator(_trim)]
Body = Annotated[str, StringConstraints(min_length=1, max_length=200_000), BeforeValidator(_trim)]
Tag = Annotated[str, StringConstraints(min_length=1, max_length=50), BeforeValidator(_trim)]
SlugPreference = Annotated[bool, Field(strict=True)] | Literal["published"]


class _ArticleFields(BaseModel):
    title: Title | None = None
    description: str | None = Field(default=None, max_length=1000)
    body: Body | None = None
    tagList: list[Tag] | None = Field(default=None, max_length=20)
    status: Literal["draft", "published"] | None = None

    @field_validator("title", "description", "body", "tagList", "status", mode="before")
    @classmethod
    def reject_explicit_nulls(cls, value: object) -> object:
        if value is None:
            raise ValueError("A value is required when this field is supplied")
        return value


class _PublicArticleUpdate(_ArticleFields):
    preserveSlug: SlugPreference = "published"


class _PublicArticleCreate(_ArticleFields):
    title: Title
    body: Body


class _ArticleMetadata(BaseModel):
    metadata: dict | None = None

    @field_validator("metadata")
    @classmethod
    def limit_metadata(cls, value: dict | None) -> dict | None:
        if value is not None:
            serialized = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            if len(serialized.encode("utf-16-le", "surrogatepass")) > 32_768:
                raise ValueError("metadata must be at most 16 KB serialized")
        return value


class ArticleCreate(_PublicArticleCreate, _ArticleMetadata):
    """Trusted service inputs for creating an article, including metadata."""


class ArticleUpdate(_PublicArticleUpdate, _ArticleMetadata):
    """Trusted service inputs for updating an article, including metadata."""

    preserveSlug: SlugPreference = False


def _json(value: object) -> object:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except (ValueError, RecursionError):
            return None
    return value


def _wire(row: Row, author: Row | None, favorites: int, favorited: bool) -> Row:
    raw_tags = _json(row.get("tagList"))
    result = {
        **row,
        "description": row.get("description") or "",
        "tagList": (
            [tag for tag in raw_tags if isinstance(tag, str)]
            if isinstance(raw_tags, list)
            else []
        ),
        "favoritesCount": favorites,
        "favorited": favorited,
    }
    result["publishedAt"] = (
        (row["publishedAt"] or row["createdAt"])
        if row["status"] == "published"
        else None
    )
    metadata = _json(row.get("metadata"))
    if isinstance(metadata, dict) and metadata:
        result["metadata"] = metadata
    else:
        result.pop("metadata", None)
    if author is not None:
        result["author"] = {
            key: author.get(key) for key in ("id", "username", "name", "avatar", "bio")
        }
    return result


def _article_error(status: int, code: str, message: str) -> ApiError:
    return ApiError(status, f"article.error.{code}", message)


def _page_size(request: Request, default: int | None = 20) -> int | None:
    raw = ",".join(request.query_params.getlist("limit"))
    size = js_optional_decimal_prefix(raw)
    return default if size is None else min(100, max(1, size))


def _offset(request: Request) -> int:
    return max(0, js_decimal_prefix(",".join(request.query_params.getlist("offset"))))


def _query(request: Request, field: str) -> str | None:
    values = request.query_params.getlist(field)
    return (js_trim(values[0]) or None) if len(values) == 1 else None


class ArticleRoutes:
    """Mount the article endpoints through an injected database and session service."""

    def __init__(
        self,
        store: DataStore,
        sessions: Sessions,
        *,
        author_profiles: bool,
        follows: bool = False,
        reactions: Reactions | None = None,
        comments: Comments | None = None,
        search: ArticleSearch | None = None,
        rate_limit: RateLimitProvider | None = None,
    ) -> None:
        self.store = store
        self.articles = ArticleStore(store)
        self.sessions = sessions
        self.author_profiles = author_profiles
        self.follows = follows
        self.reactions = reactions
        self.comments = comments
        self.search = search
        self.rate_limit = rate_limit
        self._last_created = datetime.min.replace(tzinfo=UTC)

    def router(self) -> APIRouter:
        """Expose the standalone article routes in their upstream order."""
        router = APIRouter()
        router.add_api_route(
            "/articles", self.create, methods=["POST"], status_code=201
        )
        router.add_api_route("/articles", self.list, methods=["GET"])
        if self.follows:
            router.add_api_route("/articles/feed", self.feed, methods=["GET"])
        router.add_api_route("/articles/tags", self.tags, methods=["GET"])
        if self.reactions is not None:
            router.add_api_route(
                "/articles/{slug}/favorite", self.favorite, methods=["POST"]
            )
            router.add_api_route(
                "/articles/{slug}/favorite", self.unfavorite, methods=["DELETE"]
            )
        router.add_api_route("/articles/{slug}", self.read, methods=["GET"])
        router.add_api_route("/articles/{slug}", self.update, methods=["PUT"])
        router.add_api_route(
            "/articles/{slug}", self.delete, methods=["DELETE"], status_code=204
        )
        return router

    async def check_parent_access(self, access: ResourceAccess) -> bool:
        """Apply article visibility rules to comments and reactions on the parent."""
        row = await self.articles.find_parent(
            access.resource_id,
            resource_id(access.resource_id),
            lock=access.action == "create",
        )
        if row is None:
            return False
        if access.action == "moderate":
            return row["authorId"] == access.viewer_id
        if access.action == "create":
            return row["status"] == "published"
        return row["status"] == "published" or row["authorId"] == access.viewer_id

    async def _profile(self, row: Row, viewer: str | None) -> Row:
        return (await self._hydrate([row], viewer))[0]

    async def _hydrate(self, rows: list[Row], viewer: str | None) -> list[Row]:
        favorites = (
            await self.reactions.of_type_on_parents(
                ARTICLE_RESOURCE_TYPE, [row["id"] for row in rows], FAVORITE_REACTION
            )
            if self.reactions is not None
            else []
        )
        counts = Counter(row["resourceId"] for row in favorites)
        mine = {row["resourceId"] for row in favorites if row["userId"] == viewer}
        authors: dict[str, Row | None] = {}
        if self.author_profiles:
            for author_id in dict.fromkeys(row["authorId"] for row in rows):
                authors[author_id] = await self.store.find_one("users", id=author_id)
        return [
            _wire(
                row, authors.get(row["authorId"]), counts[row["id"]], row["id"] in mine
            )
            for row in rows
        ]

    async def _slug(self, title: str, *, exclude_id: str | None = None) -> str:
        async def taken(candidate: str) -> bool:
            if candidate in _RESERVED_SLUGS:
                return True
            row = await self.store.find_one("articles", slug=candidate)
            return row is not None and row["id"] != exclude_id

        return await unique_slug(title, taken, fallback="article")

    def _time(self, previous: datetime | str | None = None) -> datetime:
        now = datetime.now(UTC)
        prior = (
            datetime.fromisoformat(previous) if isinstance(previous, str) else previous
        )
        floor = max(self._last_created, prior) if prior else self._last_created
        self._last_created = max(now, floor + timedelta(milliseconds=1))
        return self._last_created

    async def create(self, request: Request) -> Response:
        user = await self.sessions.viewer(request)
        headers = await resource_rate_limit(self.rate_limit, "article:write", request, user)
        with resource_operation(
            "article.error.createFailed", "Failed to create article", headers=headers
        ):
            session = await self.sessions.authenticate(request)
            data = await parse_resource_input(
                request,
                _PublicArticleCreate,
                validation_key="article.error.validationFailed",
                message="Invalid article.",
                report_fields=True,
            )
            row = await self.create_article(
                session.user_id, ArticleCreate(**data.model_dump(exclude_unset=True))
            )
            response = json_response(row, 201)
            response.headers.update(headers)
            return response

    async def create_article(self, user_id: str, body: ArticleCreate) -> Row:
        """Create a post and persist its tags in the same transaction."""
        tags = list(dict.fromkeys(body.tagList or []))
        status = body.status or "published"
        now = self._time()
        async with self.store.transaction():
            slug = await self._slug(body.title)
            row = await self.store.create(
                "articles",
                {
                    "slug": slug,
                    "title": body.title,
                    "description": body.description or "",
                    "body": body.body,
                    "tagList": json.dumps(tags),
                    "authorId": user_id,
                    "status": status,
                    "publishedAt": now if status == "published" else None,
                    "metadata": json.dumps(body.metadata or {}),
                    "createdAt": now,
                    "updatedAt": now,
                },
            )
            await self.articles.replace_tags(row["id"], tags)
            if self.search is not None:
                await self.search.sync(row)
        return await self._profile(row, user_id)

    async def list(self, request: Request) -> Response:
        """List public or author-owned drafts with pagination and filters."""
        viewer = await self.sessions.viewer(request)
        limit = _page_size(request) or 20
        offset = _offset(request)
        author = _query(request, "authorId") or _query(request, "author")
        favored_by = _query(request, "favoritedBy")
        requested = _query(request, "status") or "published"
        if requested not in {"draft", "published", "all"}:
            raise _article_error(
                400, "validationFailed", 'Invalid option: expected one of "draft"|"published"|"all"'
            )
        status = "published"
        if requested in {"draft", "all"}:
            if viewer is None:
                raise unauthorized()
            if author is not None and author != viewer:
                raise _article_error(403, "notAuthor", "Only the author can view draft articles")
            status, author = ("draft" if requested == "draft" else None), viewer
        if (author and resource_id(author) is None) or (
            favored_by and (self.reactions is None or resource_id(favored_by) is None)
        ):
            return json_response({"data": [], "total": 0, "limit": limit, "offset": offset})
        search = _query(request, "q") or ""
        with resource_operation("article.error.listFailed", "Failed to list articles"):
            matching_ids = None
            if self.search is not None and any(character.isalnum() for character in search):
                matching_ids = await self.search.matches(search)
            rows, total = await self.articles.page(
                status=status,
                author=author,
                tag=_query(request, "tag"),
                search=search if matching_ids is None else None,
                limit=limit,
                offset=offset,
                favorited_by=favored_by,
                matching_ids=matching_ids,
            )
            return json_response(
                {
                    "data": await self._hydrate(rows, viewer),
                    "total": total,
                    "limit": limit,
                    "offset": offset,
                }
            )

    async def tags(self, request: Request) -> Response:
        """List the tags on published articles."""
        with resource_operation("article.error.tagsFailed", "Failed to list tags"):
            return json_response(await self.articles.tags(_page_size(request, default=None)))

    async def feed(self, request: Request) -> Response:
        """Page the published articles written by authors the caller follows."""
        viewer = (await self.sessions.authenticate(request)).user_id
        limit = _page_size(request) or 20
        offset = _offset(request)
        with resource_operation("article.error.feedFailed", "Failed to load the feed"):
            rows, total = [], 0
            if self.follows:
                rows, total = await self.articles.page(
                    status="published",
                    author=None,
                    tag=None,
                    search=None,
                    limit=limit,
                    offset=offset,
                    followed_by=viewer,
                )
            return json_response(
                {
                    "data": await self._hydrate(rows, viewer),
                    "total": total,
                    "limit": limit,
                    "offset": offset,
                }
            )

    async def _row(
        self, slug: str, viewer: str | None, *, owner: bool = False, lock: bool = False
    ) -> Row:
        row = await self.articles.find_parent(slug, None, lock=lock)
        if row is None or (row["status"] == "draft" and row["authorId"] != viewer):
            raise _article_error(404, "notFound", "Article not found")
        if owner and row["authorId"] != viewer:
            raise _article_error(
                403, "notAuthor", "Only the author can change this article"
            )
        return row

    async def read(self, request: Request, slug: str) -> Response:
        """Read a published article or the caller's own draft."""
        viewer = await self.sessions.viewer(request)
        with resource_operation("article.error.readFailed", "Failed to load the article"):
            row = await self._row(slug, viewer)
            return json_response(await self._profile(row, viewer))

    async def update(self, request: Request, slug: str) -> Response:
        user = await self.sessions.viewer(request)
        headers = await resource_rate_limit(self.rate_limit, "article:write", request, user)
        with resource_operation(
            "article.error.updateFailed", "Failed to update article", headers=headers
        ):
            session = await self.sessions.authenticate(request)
            data = await parse_resource_input(
                request,
                _PublicArticleUpdate,
                validation_key="article.error.validationFailed",
                message="Invalid article.",
                report_fields=True,
            )
            changes = ArticleUpdate(**data.model_dump(exclude_none=True))
            response = json_response(await self.update_article(slug, session.user_id, changes))
            response.headers.update(headers)
            return response

    async def update_article(self, slug: str, user_id: str, body: ArticleUpdate) -> Row:
        """Update an owned article's content, publication state and tags."""
        async with self.store.transaction():
            row = await self._row(slug, user_id, owner=True, lock=True)
            now = self._time(row["updatedAt"])
            changes = body.model_dump(
                include={"title", "body", "description", "status"}, exclude_none=True
            )
            changes["updatedAt"] = now
            if (
                body.title is not None
                and body.title != row["title"]
                and not (
                    body.preserveSlug is True
                    or (body.preserveSlug == "published" and (
                        row["status"] == "published" or row["publishedAt"] is not None
                    ))
                )
            ):
                changes["slug"] = await self._slug(body.title, exclude_id=row["id"])
            if body.status is not None and body.status != row["status"]:
                changes["publishedAt"] = now if body.status == "published" else None
            if body.metadata is not None:
                changes["metadata"] = json.dumps(body.metadata)
            if body.tagList is not None:
                tags = list(dict.fromkeys(body.tagList))
                changes["tagList"] = json.dumps(tags)
                await self.articles.replace_tags(row["id"], tags)
            updated = await self.store.update(
                "articles", changes, id=row["id"], authorId=user_id
            )
            if updated is None:
                raise _article_error(404, "notFound", "Article not found")
            if self.search is not None:
                await self.search.sync(updated)
        return await self._profile(updated, user_id)

    async def favorite(self, request: Request, slug: str) -> Response:
        """Add the viewer's favorite to a published article."""
        with resource_operation("article.error.favoriteFailed", "Failed to update the favorite"):
            return await self._set_favorite(request, slug, True)

    async def unfavorite(self, request: Request, slug: str) -> Response:
        """Remove the viewer's favorite from a published article."""
        with resource_operation("article.error.favoriteFailed", "Failed to update the favorite"):
            return await self._set_favorite(request, slug, False)

    async def _set_favorite(
        self, request: Request, slug: str, favorite: bool
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        if self.reactions is None:
            raise _article_error(404, "notFound", "Article not found")
        async with self.store.transaction():
            row = await self._row(slug, user, lock=True)
            if row["status"] != "published":
                raise _article_error(404, "notFound", "Article not found")
            if favorite:
                try:
                    await self.reactions.add(
                        ARTICLE_RESOURCE_TYPE, row["id"], user, FAVORITE_REACTION
                    )
                except ReactionAccessError as error:
                    raise _article_error(
                        404, "notFound", "Article not found"
                    ) from error
            else:
                await self.reactions.remove(
                    ARTICLE_RESOURCE_TYPE, row["id"], user, FAVORITE_REACTION
                )
            return json_response(await self._profile(row, user))

    async def delete(self, request: Request, slug: str) -> Response:
        """Delete an owned article and its dependent tags and attachments."""
        user = await self.sessions.viewer(request)
        headers = await resource_rate_limit(self.rate_limit, "article:write", request, user)
        with resource_operation(
            "article.error.deleteFailed", "Failed to delete article", headers=headers
        ):
            session = await self.sessions.authenticate(request)
            async with self.store.transaction():
                row = await self._row(slug, session.user_id, owner=True, lock=True)
                if self.reactions is not None:
                    await self.reactions.remove_parent(ARTICLE_RESOURCE_TYPE, row["id"])
                if self.comments is not None:
                    await self.comments.remove_parent(ARTICLE_RESOURCE_TYPE, row["id"])
                await self.store.delete("articles", id=row["id"], authorId=session.user_id)
            if self.search is not None:
                await self.search.delete(row["id"])
        return Response(status_code=204, headers=headers)
