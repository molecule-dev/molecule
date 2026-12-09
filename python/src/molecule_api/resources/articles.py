"""Article CRUD with publication visibility, author ownership, and ordered tags."""

from __future__ import annotations

import json
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    Field,
    StringConstraints,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.js_values import (
    js_decimal_prefix,
    js_optional_decimal_prefix,
    js_trim,
)
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import ResourceAccess, ResourceAccessPolicies
from molecule_api.resources.article_search import ArticleSearch
from molecule_api.resources.article_store import ArticleStore
from molecule_api.resources.comment_service import Comments
from molecule_api.resources.reactions import ReactionAccessError, Reactions
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions, resource_id, unauthorized
from molecule_api.slug import unique_slug

RESERVED_ARTICLE_SLUGS = frozenset({"feed", "tags"})
MAX_ARTICLES_PAGE = 100
ARTICLE_RESOURCE_TYPE = "article"
FAVORITE_REACTION = "favorite"


def _trim(value: object) -> object:
    return js_trim(value) if isinstance(value, str) else value


Title = Annotated[
    str, StringConstraints(min_length=1, max_length=300), BeforeValidator(_trim)
]
Body = Annotated[
    str, StringConstraints(min_length=1, max_length=200_000), BeforeValidator(_trim)
]
Tag = Annotated[
    str, StringConstraints(min_length=1, max_length=50), BeforeValidator(_trim)
]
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
    metadata: dict[str, object] = None  # type: ignore[assignment] - optional, not nullable

    @field_validator("metadata")
    @classmethod
    def limit_metadata(cls, value: dict[str, object]) -> dict[str, object]:
        serialized = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        if len(serialized.encode("utf-16-le", "surrogatepass")) > 32_768:
            raise ValueError("metadata must be at most 16 KB serialized")
        return value


class ArticleCreate(_PublicArticleCreate, _ArticleMetadata):
    """Trusted service inputs for creating an article, including metadata."""

    tagList: list[str] | None = None


class ArticleUpdate(_PublicArticleUpdate, _ArticleMetadata):
    """Trusted service inputs for updating an article, including metadata."""

    preserveSlug: SlugPreference = False
    tagList: list[str] | None = None


def _clean_tags(tags: list[str]) -> list[str]:
    return list(dict.fromkeys(cleaned for value in tags if (cleaned := js_trim(value))))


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
    return default if size is None else min(MAX_ARTICLES_PAGE, max(1, size))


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

    def register_article_resource_access(
        self, access: ResourceAccessPolicies, *, force: bool = False
    ) -> None:
        """Register article attachment policies in the application registry."""
        for resource_type in (ARTICLE_RESOURCE_TYPE, "articles"):
            access.register(resource_type, self.check_parent_access, replace=force)

    async def _profile(self, row: Row, viewer: str | None) -> Row:
        return (await self.hydrate_articles([row], viewer))[0]

    async def hydrate_articles(
        self, rows: list[Row], viewer: str | None = None
    ) -> list[Row]:
        """Decode rows with public profiles and the viewer's favorite state."""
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

    async def unique_article_slug(
        self, title: str, *, exclude_id: str | None = None
    ) -> str:
        """Find the next available article slug without reserving it."""

        async def taken(candidate: str) -> bool:
            if candidate in RESERVED_ARTICLE_SLUGS:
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
        headers = await resource_rate_limit(
            self.rate_limit, "article:write", request, user
        )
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
        tags = _clean_tags(body.tagList or [])
        status = body.status or "published"
        now = self._time()
        async with self.store.transaction():
            slug = await self.unique_article_slug(body.title)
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
                400,
                "validationFailed",
                'Invalid option: expected one of "draft"|"published"|"all"',
            )
        if requested in {"draft", "all"}:
            if viewer is None:
                raise unauthorized()
            if author is not None and author != viewer:
                raise _article_error(
                    403, "notAuthor", "Only the author can view draft articles"
                )
        with resource_operation("article.error.listFailed", "Failed to list articles"):
            return json_response(
                await self.list_articles(
                    status=requested,
                    author=author,
                    viewer=viewer,
                    favored_by=favored_by,
                    search=_query(request, "q"),
                    tag=_query(request, "tag"),
                    limit=limit,
                    offset=offset,
                )
            )

    async def list_articles(
        self,
        *,
        status: Literal["draft", "published", "all"] = "published",
        author: str | None = None,
        viewer: str | None = None,
        favored_by: str | None = None,
        search: str | None = None,
        tag: str | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Row:
        """Page articles visible to the caller with optional author, tag and search filters."""
        limit, offset = min(MAX_ARTICLES_PAGE, max(1, limit)), max(0, offset)
        empty = {"data": [], "total": 0, "limit": limit, "offset": offset}
        published: str | None = "published"
        if status == "draft":
            if not viewer or (author and author != viewer):
                return empty
            author, published = viewer, "draft"
        if status == "all" and viewer and (author is None or author == viewer):
            author, published = viewer, None
        if (author and resource_id(author) is None) or (
            favored_by and (self.reactions is None or resource_id(favored_by) is None)
        ):
            return empty
        text = js_trim(search or "")
        matching_ids = None
        if self.search is not None and any(character.isalnum() for character in text):
            matching_ids = await self.search.matches(text)
        rows, total = await self.articles.page(
            status=published,
            author=author,
            tag=tag,
            search=text if matching_ids is None else None,
            limit=limit,
            offset=offset,
            favorited_by=favored_by,
            matching_ids=matching_ids,
        )
        return {
            **empty,
            "data": await self.hydrate_articles(rows, viewer),
            "total": total,
        }

    async def tags(self, request: Request) -> Response:
        """List the tags on published articles."""
        with resource_operation("article.error.tagsFailed", "Failed to list tags"):
            limit = _page_size(request, default=None)
            return json_response(
                await (self.all_tags() if limit is None else self.popular_tags(limit))
            )

    async def all_tags(self) -> list[Row]:
        """Count every tag on published articles."""
        return await self.articles.tags(None)

    async def popular_tags(self, limit: float = 20) -> list[Row]:
        """Count the most used tags on published articles."""
        if limit == float("inf"):
            return await self.all_tags()
        return await self.articles.tags(int(max(1, limit)))

    async def feed(self, request: Request) -> Response:
        """Page the published articles written by authors the caller follows."""
        viewer = (await self.sessions.authenticate(request)).user_id
        limit = _page_size(request) or 20
        offset = _offset(request)
        with resource_operation("article.error.feedFailed", "Failed to load the feed"):
            return json_response(
                await self.get_feed(viewer, limit=limit, offset=offset)
            )

    async def get_feed(self, viewer: str, *, limit: int = 20, offset: int = 0) -> Row:
        """Page published articles from canonical user IDs the viewer follows."""
        limit, offset = min(MAX_ARTICLES_PAGE, max(1, limit)), max(0, offset)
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
        return {
            "data": await self.hydrate_articles(rows, viewer),
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    async def find_article_row(self, slug: str) -> Row | None:
        """Find the stored article by slug before applying visibility."""
        return await self.articles.find_parent(slug, None)

    async def _visible(self, row: Row | None, viewer: str | None) -> Row | None:
        if row is None or (row["status"] == "draft" and row["authorId"] != viewer):
            return None
        return await self._profile(row, viewer)

    async def get_article_by_slug(
        self, slug: str, viewer: str | None = None
    ) -> Row | None:
        """Return a published article or the viewer's own draft by slug."""
        return await self._visible(await self.find_article_row(slug), viewer)

    async def get_article_by_id(
        self, article_id: str, viewer: str | None = None
    ) -> Row | None:
        """Return a visible article by its canonical ID."""
        identifier = resource_id(article_id)
        if identifier is None:
            return None
        return await self._visible(
            await self.store.find_one("articles", id=identifier), viewer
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
        with resource_operation(
            "article.error.readFailed", "Failed to load the article"
        ):
            row = await self.get_article_by_slug(slug, viewer)
            if row is None:
                raise _article_error(404, "notFound", "Article not found")
            return json_response(row)

    async def update(self, request: Request, slug: str) -> Response:
        user = await self.sessions.viewer(request)
        headers = await resource_rate_limit(
            self.rate_limit, "article:write", request, user
        )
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
            response = json_response(
                await self.update_article(slug, session.user_id, changes)
            )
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
                    or (
                        body.preserveSlug == "published"
                        and (
                            row["status"] == "published"
                            or row["publishedAt"] is not None
                        )
                    )
                )
            ):
                changes["slug"] = await self.unique_article_slug(
                    body.title, exclude_id=row["id"]
                )
            if body.status is not None and body.status != row["status"]:
                changes["publishedAt"] = now if body.status == "published" else None
            if body.metadata is not None:
                changes["metadata"] = json.dumps(body.metadata)
            if body.tagList is not None:
                tags = _clean_tags(body.tagList)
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
        with resource_operation(
            "article.error.favoriteFailed", "Failed to update the favorite"
        ):
            return await self._set_favorite(request, slug, True)

    async def unfavorite(self, request: Request, slug: str) -> Response:
        """Remove the viewer's favorite from a published article."""
        with resource_operation(
            "article.error.favoriteFailed", "Failed to update the favorite"
        ):
            return await self._set_favorite(request, slug, False)

    async def _set_favorite(
        self, request: Request, slug: str, favorite: bool
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        row = await self.set_favorite(slug, user, favorite)
        if row is None:
            raise _article_error(404, "notFound", "Article not found")
        return json_response(row)

    async def set_favorite(self, slug: str, user: str, favorite: bool) -> Row | None:
        """Add or remove a favorite only on a published article."""
        if self.reactions is None:
            return None
        async with self.store.transaction():
            row = await self.articles.find_parent(slug, None, lock=True)
            if row is None or row["status"] != "published":
                return None
            if favorite:
                try:
                    await self.reactions.add(
                        ARTICLE_RESOURCE_TYPE, row["id"], user, FAVORITE_REACTION
                    )
                except ReactionAccessError:
                    return None
            else:
                await self.reactions.remove(
                    ARTICLE_RESOURCE_TYPE, row["id"], user, FAVORITE_REACTION
                )
            return await self._profile(row, user)

    async def delete(self, request: Request, slug: str) -> Response:
        """Delete an owned article and its dependent tags and attachments."""
        user = await self.sessions.viewer(request)
        headers = await resource_rate_limit(
            self.rate_limit, "article:write", request, user
        )
        with resource_operation(
            "article.error.deleteFailed", "Failed to delete article", headers=headers
        ):
            session = await self.sessions.authenticate(request)
            await self.delete_article(slug, session.user_id)
        return Response(status_code=204, headers=headers)

    async def delete_article(self, slug: str, user_id: str) -> None:
        """Delete an owned article with its tags, favorites, and comments."""
        async with self.store.transaction():
            row = await self._row(slug, user_id, owner=True, lock=True)
            if self.reactions is not None:
                await self.reactions.remove_parent(ARTICLE_RESOURCE_TYPE, row["id"])
            if self.comments is not None:
                await self.comments.remove_parent(ARTICLE_RESOURCE_TYPE, row["id"])
            await self.store.delete("articles", id=row["id"], authorId=user_id)
        if self.search is not None:
            await self.search.delete(row["id"])
