"""Article CRUD with publication visibility, author ownership, and ordered tags."""

import json
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.resources.access import ResourceAccess
from molecule_api.resources.article_search import ArticleSearch
from molecule_api.resources.article_store import ArticleStore
from molecule_api.resources.comment_service import Comments
from molecule_api.resources.reactions import ReactionAccessError, Reactions
from molecule_api.session import Sessions, resource_id
from molecule_api.slug import unique_slug

_RESERVED_SLUGS = {"feed", "tags"}
ARTICLE_RESOURCE_TYPE = "article"
FAVORITE_REACTION = "favorite"
Title = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)
]
Body = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200000)
]
Tag = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=50)
]


class ArticleUpdate(BaseModel):
    """Fields allowed in an article update."""

    title: Title | None = None
    description: str | None = Field(default=None, max_length=1000)
    body: Body | None = None
    tagList: list[Tag] | None = Field(default=None, max_length=20)
    status: Literal["draft", "published"] | None = None
    preserveSlug: bool = False
    metadata: dict | None = None

    @field_validator("metadata")
    @classmethod
    def limit_metadata(cls, value: dict | None) -> dict | None:
        """Limit serialized metadata to the upstream size budget."""
        if (
            value is not None
            and len(json.dumps(value, ensure_ascii=False, separators=(",", ":")))
            > 16384
        ):
            raise ValueError("metadata must be at most 16 KB serialized")
        return value


class ArticleCreate(ArticleUpdate):
    """Inputs for creating an article."""

    title: Title
    body: Body


def _wire(row: Row, author: Row | None, favorites: int, favorited: bool) -> Row:
    result = {
        **row,
        "tagList": json.loads(row["tagList"]),
        "favoritesCount": favorites,
        "favorited": favorited,
    }
    result["publishedAt"] = (
        (row["publishedAt"] or row["createdAt"])
        if row["status"] == "published"
        else None
    )
    metadata = json.loads(row["metadata"])
    if metadata:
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


def _int(value: str | None, fallback: int, minimum: int, maximum: int) -> int:
    try:
        return min(maximum, max(minimum, int(value))) if value is not None else fallback
    except ValueError:
        return fallback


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
    ) -> None:
        self.store = store
        self.articles = ArticleStore(store)
        self.sessions = sessions
        self.author_profiles = author_profiles
        self.follows = follows
        self.reactions = reactions
        self.comments = comments
        self.search = search
        self._last_created = datetime.min.replace(tzinfo=UTC)

    def router(self) -> APIRouter:
        """Expose the standalone article routes in their upstream order."""
        router = APIRouter()
        router.add_api_route(
            "/articles", self.create, methods=["POST"], status_code=201
        )
        router.add_api_route("/articles", self.list, methods=["GET"])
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

    async def create(self, request: Request, body: ArticleCreate) -> Response:
        """Create a post and persist its tags in the same transaction."""
        session = await self.sessions.authenticate(request)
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
                    "authorId": session.user_id,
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
        return json_response(await self._profile(row, session.user_id), 201)

    async def list(self, request: Request) -> Response:
        """List public or author-owned drafts with pagination and filters."""
        viewer = await self.sessions.viewer(request)
        params = request.query_params
        limit = _int(params.get("limit"), 20, 1, 100)
        offset = _int(params.get("offset"), 0, 0, 2**31 - 1)
        author = params.get("authorId") or params.get("author")
        favored_by = params.get("favoritedBy")
        requested = params.get("status", "published")
        if requested not in {"draft", "published", "all"}:
            raise _article_error(400, "validationFailed", "Invalid publication status.")
        status = "published"
        if (
            (author and resource_id(author) is None)
            or (
                favored_by
                and (self.reactions is None or resource_id(favored_by) is None)
            )
            or (requested == "draft" and (not viewer or author not in (None, viewer)))
        ):
            return json_response(
                {"data": [], "total": 0, "limit": limit, "offset": offset}
            )
        if requested == "draft":
            status, author = "draft", viewer
        elif requested == "all" and viewer and author in (None, viewer):
            status, author = None, viewer
        search = (params.get("q") or "").strip()
        matching_ids = None
        if self.search is not None and any(character.isalnum() for character in search):
            matching_ids = await self.search.matches(search)
        rows, total = await self.articles.page(
            status=status,
            author=author,
            tag=params.get("tag"),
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
        limit = request.query_params.get("limit")
        return json_response(
            await self.articles.tags(_int(limit, 20, 1, 100) if limit else None)
        )

    async def feed(self, request: Request) -> Response:
        """Page the published articles written by authors the caller follows."""
        viewer = (await self.sessions.authenticate(request)).user_id
        limit = _int(request.query_params.get("limit"), 20, 1, 100)
        offset = _int(request.query_params.get("offset"), 0, 0, 2**31 - 1)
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
            raise _article_error(404, "notFound", "Article not found.")
        if owner and row["authorId"] != viewer:
            raise _article_error(
                403, "forbidden", "Only the author may change this article."
            )
        return row

    async def read(self, request: Request, slug: str) -> Response:
        """Read a published article or the caller's own draft."""
        viewer = await self.sessions.viewer(request)
        return json_response(await self._profile(await self._row(slug, viewer), viewer))

    async def update(
        self, request: Request, slug: str, body: ArticleUpdate
    ) -> Response:
        """Update an owned article's content, publication state and tags."""
        session = await self.sessions.authenticate(request)
        async with self.store.transaction():
            row = await self._row(slug, session.user_id, owner=True, lock=True)
            now = self._time(row["updatedAt"])
            changes = body.model_dump(
                include={"title", "body", "description", "status"}, exclude_none=True
            )
            changes["updatedAt"] = now
            if (
                body.title is not None
                and body.title != row["title"]
                and not body.preserveSlug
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
                "articles", changes, id=row["id"], authorId=session.user_id
            )
            if updated is None:
                raise _article_error(404, "notFound", "Article not found.")
            if self.search is not None:
                await self.search.sync(updated)
        return json_response(await self._profile(updated, session.user_id))

    async def favorite(self, request: Request, slug: str) -> Response:
        """Add the viewer's favorite to a published article."""
        return await self._set_favorite(request, slug, True)

    async def unfavorite(self, request: Request, slug: str) -> Response:
        """Remove the viewer's favorite from a published article."""
        return await self._set_favorite(request, slug, False)

    async def _set_favorite(
        self, request: Request, slug: str, favorite: bool
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        if self.reactions is None:
            raise _article_error(404, "notFound", "Article not found.")
        async with self.store.transaction():
            row = await self._row(slug, user, lock=True)
            if row["status"] != "published":
                raise _article_error(404, "notFound", "Article not found.")
            if favorite:
                try:
                    await self.reactions.add(
                        ARTICLE_RESOURCE_TYPE, row["id"], user, FAVORITE_REACTION
                    )
                except ReactionAccessError as error:
                    raise _article_error(
                        404, "notFound", "Article not found."
                    ) from error
            else:
                await self.reactions.remove(
                    ARTICLE_RESOURCE_TYPE, row["id"], user, FAVORITE_REACTION
                )
            return json_response(await self._profile(row, user))

    async def delete(self, request: Request, slug: str) -> Response:
        """Delete an owned article and its dependent tags and attachments."""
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
        return Response(status_code=204)
