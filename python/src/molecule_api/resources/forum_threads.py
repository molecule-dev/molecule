"""Public forum discussions with atomic replies, views, and votes."""

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from inspect import isawaitable
from typing import Annotated, Literal, cast
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
)
from pydantic_core import PydanticCustomError

from molecule_api.database import DataStore, Row
from molecule_api.http import json_response
from molecule_api.i18n import I18n
from molecule_api.request_validation import (
    UuidString,
    coerce_numeric_query,
    validate_body,
    validate_query,
)
from molecule_api.session import Sessions, resource_id
from molecule_api.slug import slugify

_THREADS = "forum_threads"
_REPLIES = "forum_replies"
_VOTES = "forum_votes"
type ThreadStatus = Literal["open", "closed", "locked", "archived"]
type ModeratorCheck = Callable[[str], bool | Awaitable[bool]]
type VoteTarget = Literal["thread", "reply"]


Title = Annotated[str, StringConstraints(min_length=1, max_length=255)]
ThreadText = Annotated[str, StringConstraints(min_length=1, max_length=50_000)]
ReplyText = Annotated[str, StringConstraints(min_length=1, max_length=20_000)]
QueryInt = Annotated[int, BeforeValidator(coerce_numeric_query)]


def _vote_value(value: object) -> int:
    if type(value) not in (int, float) or value not in (-1, 1):
        raise PydanticCustomError("invalid_union", "Invalid input")
    return 1 if value == 1 else -1


class ThreadCreate(BaseModel):
    model_config = ConfigDict(strict=True)
    title: Title
    body: ThreadText
    category_id: UuidString | None = None


class ThreadUpdate(BaseModel):
    model_config = ConfigDict(strict=True)
    title: Title = Field(default="")
    body: ThreadText = Field(default="")
    category_id: UuidString | None = None
    status: ThreadStatus = "open"
    is_pinned: bool = False


class ReplyCreate(BaseModel):
    model_config = ConfigDict(strict=True)
    body: ReplyText
    parent_reply_id: UuidString | None = None


class VoteInput(BaseModel):
    value: Annotated[int, BeforeValidator(_vote_value)]


class ThreadQuery(BaseModel):
    category_id: UuidString | None = None
    status: ThreadStatus | None = None
    sort: Literal["recent", "top", "pinned"] = "recent"
    page: QueryInt = Field(default=1, ge=1)
    limit: QueryInt = Field(default=25, ge=1, le=100)


def _thread(row: Row) -> Row:
    return {**row, "is_pinned": bool(row["is_pinned"])}


def _reply(row: Row) -> Row:
    return {**row, "is_deleted": bool(row["is_deleted"])}


_validate_list = validate_query(ThreadQuery)
_validate_create = validate_body(ThreadCreate)
_validate_update = validate_body(ThreadUpdate)
_validate_reply = validate_body(ReplyCreate)
_validate_vote = validate_body(VoteInput)


class ForumThreads:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def page(self, query: ThreadQuery) -> Row:
        filters = query.model_dump(include={"category_id", "status"}, exclude_none=True)
        activity = (("last_activity_at", True), ("id", True))
        order = {
            "recent": activity,
            "top": (("vote_score", True), *activity),
            "pinned": (("is_pinned", True), *activity),
        }[query.sort]
        rows = await self.store.find_many(
            _THREADS,
            **filters,
            order_by=order,
            limit=query.limit,
            offset=(query.page - 1) * query.limit,
        )
        return {
            "data": [_thread(row) for row in rows],
            "total": await self.store.count(_THREADS, **filters),
        }

    async def get(self, thread_id: str) -> Row | None:
        identifier = resource_id(thread_id)
        row = await self.store.find_one(_THREADS, id=identifier) if identifier else None
        return _thread(row) if row else None

    async def create(self, author: str, data: ThreadCreate) -> Row:
        return _thread(
            await self.store.create(
                _THREADS,
                {
                    "id": str(uuid4()),
                    "author_id": author,
                    **data.model_dump(),
                    "slug": slugify(data.title, max_length=120),
                },
            )
        )

    async def update(
        self,
        thread_id: str,
        author: str,
        moderator: bool,
        patch: ThreadUpdate,
    ) -> Row | None:
        identifier = resource_id(thread_id)
        changes = patch.model_dump(exclude_unset=True)
        if not identifier or (
            not moderator and {"is_pinned", "status"} & changes.keys()
        ):
            return None
        filters = {} if moderator else {"author_id": author}
        row = await self.store.update(_THREADS, changes, id=identifier, **filters)
        return _thread(row) if row else None

    async def delete(self, thread_id: str, author: str, moderator: bool) -> bool:
        identifier = resource_id(thread_id)
        filters = {} if moderator else {"author_id": author}
        return bool(
            identifier and await self.store.delete(_THREADS, id=identifier, **filters)
        )

    async def view(self, thread_id: str) -> Row | None:
        identifier = resource_id(thread_id)
        if identifier is None:
            return None
        changed = await self.store.database.query(
            """UPDATE "forum_threads" SET "view_count" = "view_count" + 1
               WHERE "id" = $1 RETURNING *""",
            (identifier,),
        )
        if not changed.rows:
            return None
        row = changed.rows[0]
        return _thread({**row, "view_count": row["view_count"] - 1})

    async def replies(self, thread_id: str) -> list[Row]:
        rows = await self.store.find_many(
            _REPLIES,
            thread_id=thread_id,
            order_by=("created_at", "id"),
            limit=None,
        )
        return [_reply(row) for row in rows]

    async def reply(self, thread_id: str, author: str, data: ReplyCreate) -> Row | None:
        identifier = resource_id(thread_id)
        if identifier is None:
            return None
        async with self.store.transaction():
            thread = await self.store.find_one_for_update(_THREADS, id=identifier)
            if not thread or thread["status"] in {"locked", "archived"}:
                return None
            if data.parent_reply_id and not await self.store.find_one(
                _REPLIES,
                id=data.parent_reply_id,
                thread_id=identifier,
            ):
                return None
            row = await self.store.create(
                _REPLIES,
                {
                    "id": str(uuid4()),
                    "thread_id": identifier,
                    "author_id": author,
                    **data.model_dump(),
                },
            )
            await self.store.update(
                _THREADS,
                {
                    "reply_count": thread["reply_count"] + 1,
                    "last_activity_at": datetime.now(UTC),
                },
                id=identifier,
            )
            return _reply(row)

    async def delete_reply(self, reply_id: str, author: str, moderator: bool) -> bool:
        identifier = resource_id(reply_id)
        if identifier is None:
            return False
        filters = {} if moderator else {"author_id": author}
        return bool(
            await self.store.update(
                _REPLIES,
                {"is_deleted": True, "body": "[deleted]"},
                id=identifier,
                **filters,
            )
        )

    async def vote(
        self,
        user_id: str,
        target: VoteTarget,
        target_id: str,
        value: int,
    ) -> int | None:
        identifier = resource_id(target_id)
        if identifier is None:
            return None
        table = _THREADS if target == "thread" else _REPLIES
        async with self.store.transaction():
            row = await self.store.find_one_for_update(table, id=identifier)
            if row is None:
                return None
            identity = {
                "user_id": user_id,
                "target_type": target,
                "target_id": identifier,
            }
            prior = await self.store.find_one(_VOTES, **identity)
            score = row["vote_score"]
            if prior is None:
                await self.store.create(
                    _VOTES, {"id": str(uuid4()), **identity, "value": value}
                )
                score += value
            elif prior["value"] != value:
                await self.store.update(_VOTES, {"value": value}, id=prior["id"])
                score += value - prior["value"]
            if score != row["vote_score"]:
                await self.store.update(table, {"vote_score": score}, id=identifier)
            return score


class ForumRoutes:
    def __init__(
        self,
        service: ForumThreads,
        sessions: Sessions,
        locale: I18n,
        is_moderator: ModeratorCheck | None = None,
    ) -> None:
        self.service, self.sessions, self.is_moderator = service, sessions, is_moderator
        self.locale = locale

    def router(self, *, prefix: str = "/forum-threads") -> APIRouter:
        router = APIRouter(prefix=prefix)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"])
        router.add_api_route("/{thread_id}", self.read, methods=["GET"])
        router.add_api_route("/{thread_id}", self.update, methods=["PUT"])
        router.add_api_route("/{thread_id}", self.delete, methods=["DELETE"])
        router.add_api_route("/{thread_id}/replies", self.replies, methods=["GET"])
        router.add_api_route("/{thread_id}/replies", self.reply, methods=["POST"])
        router.add_api_route("/{thread_id}/vote", self.vote_thread, methods=["POST"])
        router.add_api_route(
            "/replies/{reply_id}", self.delete_reply, methods=["DELETE"]
        )
        router.add_api_route(
            "/replies/{reply_id}/vote", self.vote_reply, methods=["POST"]
        )
        return router

    async def _moderator(self, user_id: str) -> bool:
        if self.is_moderator is None:
            return False
        outcome = self.is_moderator(user_id)
        return await outcome if isawaitable(outcome) else outcome

    async def list(self, request: Request) -> Response:
        query = cast(ThreadQuery, (await _validate_list(request)).query)
        return json_response(await self.service.page(query))

    def _not_found(self, kind: VoteTarget = "thread") -> Response:
        error = self.locale.translate(
            f"{kind}.notFound", default=f"{kind.capitalize()} not found"
        )
        return json_response({"error": error}, 404)

    async def read(self, thread_id: str) -> Response:
        row = await self.service.view(thread_id)
        if row is None:
            return self._not_found()
        return json_response(row)

    async def replies(self, thread_id: str) -> Response:
        parent = await self.service.get(thread_id)
        if parent is None:
            return self._not_found()
        return json_response(await self.service.replies(parent["id"]))

    async def create(self, request: Request) -> Response:
        data = cast(ThreadCreate, (await _validate_create(request)).body)
        user = await self.sessions.authenticate(request)
        return json_response(await self.service.create(user.user_id, data), 201)

    async def update(self, request: Request, thread_id: str) -> Response:
        data = cast(ThreadUpdate, (await _validate_update(request)).body)
        user = await self.sessions.authenticate(request)
        row = await self.service.update(
            thread_id, user.user_id, await self._moderator(user.user_id), data
        )
        if row is None:
            return self._not_found()
        return json_response(row)

    async def delete(self, request: Request, thread_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        if not await self.service.delete(
            thread_id, user.user_id, await self._moderator(user.user_id)
        ):
            return self._not_found()
        return Response(status_code=204)

    async def reply(self, request: Request, thread_id: str) -> Response:
        data = cast(ReplyCreate, (await _validate_reply(request)).body)
        user = await self.sessions.authenticate(request)
        row = await self.service.reply(thread_id, user.user_id, data)
        if row is None:
            error = self.locale.translate(
                "thread.locked", default="Thread is closed for replies"
            )
            return json_response({"error": error}, 400)
        return json_response(row, 201)

    async def delete_reply(self, request: Request, reply_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        if not await self.service.delete_reply(
            reply_id,
            user.user_id,
            await self._moderator(user.user_id),
        ):
            return self._not_found("reply")
        return Response(status_code=204)

    async def _vote(
        self, request: Request, kind: VoteTarget, identifier: str
    ) -> Response:
        data = cast(VoteInput, (await _validate_vote(request)).body)
        user = await self.sessions.authenticate(request)
        score = await self.service.vote(user.user_id, kind, identifier, data.value)
        if score is None:
            return self._not_found(kind)
        return json_response({"score": score})

    async def vote_thread(self, request: Request, thread_id: str) -> Response:
        return await self._vote(request, "thread", thread_id)

    async def vote_reply(self, request: Request, reply_id: str) -> Response:
        return await self._vote(request, "reply", reply_id)
