"""Private threads, authored messages, and bounded unread tracking."""

from datetime import UTC, datetime
from typing import Annotated, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
    resource_pagination,
)
from molecule_api.session import Session, Sessions, resource_id

_THREADS = "threads"
_MESSAGES = "thread_messages"
_VALIDATION_KEY = "thread.error.validationFailed"
Title = Annotated[str, StringConstraints(min_length=1, max_length=500)]
ResourceText = Annotated[str, StringConstraints(min_length=1, max_length=255)]
MessageText = Annotated[str, StringConstraints(min_length=1, max_length=10_000)]


class ThreadInput(BaseModel):
    model_config = ConfigDict(strict=True)
    title: Title
    resourceType: ResourceText | None = None
    resourceId: ResourceText | None = None

    @field_validator("resourceType", "resourceId")
    @classmethod
    def require_text_if_given(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("Resource values must be strings when supplied")
        return value


class ThreadPatch(BaseModel):
    model_config = ConfigDict(strict=True)
    title: Title | None = None
    closed: bool = False

    @field_validator("title")
    @classmethod
    def require_title_if_given(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("Thread title must be a string")
        return value


class ThreadMessageInput(BaseModel):
    model_config = ConfigDict(strict=True)
    body: MessageText


class ReadPosition(BaseModel):
    model_config = ConfigDict(strict=True)
    lastReadMessageId: Annotated[str, StringConstraints(min_length=1)]


class ThreadFilters(TypedDict, total=False):
    resourceType: str
    resourceId: str
    closed: bool


def _thread(row: Row) -> Row:
    return {**row, "closed": bool(row["closed"])}


class Threads:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def create(self, creator: str, data: ThreadInput) -> Row:
        return _thread(
            await self.store.create(
                _THREADS,
                {
                    "id": str(uuid4()),
                    "creatorId": creator,
                    **data.model_dump(),
                },
            )
        )

    async def get(self, thread_id: str, creator: str) -> Row | None:
        row = await self.store.find_one(_THREADS, id=thread_id, creatorId=creator)
        return _thread(row) if row else None

    async def page(
        self, creator: str, filters: ThreadFilters, *, limit: int = 20, offset: int = 0
    ) -> Row:
        rows = await self.store.find_many(
            _THREADS,
            creatorId=creator,
            order_by=(("updatedAt", True), "id"),
            limit=limit,
            offset=offset,
            **filters,
        )
        return {
            "data": [_thread(row) for row in rows],
            "total": await self.store.count(_THREADS, creatorId=creator, **filters),
            "limit": limit,
            "offset": offset,
        }

    async def update(
        self, thread_id: str, creator: str, patch: ThreadPatch
    ) -> Row | None:
        row = await self.store.update(
            _THREADS,
            {
                **patch.model_dump(exclude_unset=True),
                "updatedAt": datetime.now(UTC),
            },
            id=thread_id,
            creatorId=creator,
        )
        return _thread(row) if row else None

    async def delete(self, thread_id: str, creator: str) -> bool:
        return bool(await self.store.delete(_THREADS, id=thread_id, creatorId=creator))

    async def add_message(self, thread_id: str, creator: str, body: str) -> Row | None:
        async with self.store.transaction():
            thread = await self.store.find_one_for_update(
                _THREADS, id=thread_id, creatorId=creator, closed=False
            )
            if not thread:
                return None
            row = await self.store.create(
                _MESSAGES,
                {
                    "id": str(uuid4()),
                    "threadId": thread_id,
                    "userId": creator,
                    "body": body,
                },
            )
            await self.store.update(
                _THREADS, {"updatedAt": datetime.now(UTC)}, id=thread_id
            )
            return row

    async def messages(
        self, thread_id: str, *, limit: int = 50, offset: int = 0
    ) -> Row:
        rows = await self.store.find_many(
            _MESSAGES,
            threadId=thread_id,
            order_by=("createdAt", "id"),
            limit=limit,
            offset=offset,
        )
        return {
            "data": rows,
            "total": await self.store.count(_MESSAGES, threadId=thread_id),
            "limit": limit,
            "offset": offset,
        }

    async def edit_message(self, message_id: str, author: str, body: str) -> Row | None:
        now = datetime.now(UTC)
        return await self.store.update(
            _MESSAGES,
            {"body": body, "editedAt": now, "updatedAt": now},
            id=message_id,
            userId=author,
        )

    async def delete_message(self, message_id: str, author: str) -> bool:
        return bool(await self.store.delete(_MESSAGES, id=message_id, userId=author))

    async def mark_read(self, thread_id: str, creator: str, message_id: str) -> bool:
        async with self.store.transaction():
            if (
                await self.store.find_one_for_update(
                    _THREADS, id=thread_id, creatorId=creator
                )
                is None
            ):
                return False
            if (
                await self.store.find_one_for_update(
                    _MESSAGES, id=message_id, threadId=thread_id
                )
                is None
            ):
                return False
            await self.store.database.query(
                '''INSERT INTO "thread_read_status" ("threadId", "userId", "lastReadMessageId", "updatedAt")
                   VALUES ($1, $2, $3, $4) ON CONFLICT ("threadId", "userId") DO UPDATE
                   SET "lastReadMessageId" = excluded."lastReadMessageId", "updatedAt" = excluded."updatedAt"''',
                [thread_id, creator, message_id, datetime.now(UTC)],
            )
            return True

    async def unread(self, creator: str) -> int:
        result = await self.store.database.query(
            """SELECT COUNT(*) AS count FROM "threads" thread
               LEFT JOIN "thread_read_status" status ON status."threadId" = thread."id" AND status."userId" = $1
               LEFT JOIN "thread_messages" last_read ON last_read."threadId" = thread."id" AND last_read."id" = status."lastReadMessageId"
               WHERE thread."creatorId" = $1 AND EXISTS (
                   SELECT 1 FROM "thread_messages" message WHERE message."threadId" = thread."id"
                   AND (last_read."id" IS NULL OR message."createdAt" > last_read."createdAt")
               )""",
            [creator],
        )
        return int(result.rows[0]["count"])


def _not_found() -> ApiError:
    return ApiError(404, "resource.error.notFound", "Not found.")


class ThreadRoutes:
    def __init__(self, threads: Threads, sessions: Sessions) -> None:
        self.threads, self.sessions = threads, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/threads")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/unread", self.unread, methods=["GET"])
        router.add_api_route("/{threadId}", self.read, methods=["GET"])
        router.add_api_route("/{threadId}", self.update, methods=["PATCH"])
        router.add_api_route(
            "/{threadId}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route("/{threadId}/messages", self.messages, methods=["GET"])
        router.add_api_route(
            "/{threadId}/messages",
            self.create_message,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/messages/{messageId}", self.edit_message, methods=["PUT"]
        )
        router.add_api_route(
            "/messages/{messageId}",
            self.delete_message,
            methods=["DELETE"],
            status_code=204,
        )
        router.add_api_route(
            "/{threadId}/read", self.mark_read, methods=["POST"], status_code=204
        )
        return router

    async def _subject(
        self, request: Request, identifier: str
    ) -> tuple[Session, str]:
        session = await self.sessions.authenticate(request)
        normalized = resource_id(identifier)
        if not normalized:
            raise _not_found()
        return session, normalized

    async def create(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            ThreadInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid thread",
            report_fields=True,
            count_code_points=True,
        )
        with resource_operation("thread.error.createFailed", "Failed to create thread"):
            return json_response(await self.threads.create(session.user_id, data), 201)

    async def list(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        query = request.query_params
        filters: ThreadFilters = {}
        if (resource_type := query.get("resourceType")) is not None:
            filters["resourceType"] = resource_type
        if (parent_id := query.get("resourceId")) is not None:
            filters["resourceId"] = parent_id
        if (closed := query.get("closed")) in ("true", "false"):
            filters["closed"] = closed == "true"
        with resource_operation("thread.error.listFailed", "Failed to list threads"):
            return json_response(
                await self.threads.page(
                    session.user_id,
                    filters,
                    **resource_pagination(request, retain_offset=True),
                )
            )

    async def read(self, threadId: str, request: Request) -> Response:
        session, thread = await self._subject(request, threadId)
        with resource_operation("thread.error.readFailed", "Failed to read thread"):
            row = await self.threads.get(thread, session.user_id)
        if not row:
            raise _not_found()
        return json_response(row)

    async def update(self, threadId: str, request: Request) -> Response:
        session, thread = await self._subject(request, threadId)
        patch = await parse_resource_input(
            request,
            ThreadPatch,
            validation_key=_VALIDATION_KEY,
            message="Invalid thread update",
            report_fields=True,
            count_code_points=True,
        )
        with resource_operation("thread.error.updateFailed", "Failed to update thread"):
            row = await self.threads.update(thread, session.user_id, patch)
        if not row:
            raise _not_found()
        return json_response(row)

    async def delete(self, threadId: str, request: Request) -> Response:
        session, thread = await self._subject(request, threadId)
        with resource_operation("thread.error.deleteFailed", "Failed to delete thread"):
            deleted = await self.threads.delete(thread, session.user_id)
        if not deleted:
            raise _not_found()
        return Response(status_code=204)

    async def messages(self, threadId: str, request: Request) -> Response:
        session, thread = await self._subject(request, threadId)
        with resource_operation("thread.error.messagesFailed", "Failed to list messages"):
            if not await self.threads.get(thread, session.user_id):
                raise _not_found()
            return json_response(
                await self.threads.messages(
                    thread,
                    **resource_pagination(request, default_limit=50, retain_offset=True),
                )
            )

    async def create_message(self, threadId: str, request: Request) -> Response:
        session, thread = await self._subject(request, threadId)
        message = await parse_resource_input(
            request,
            ThreadMessageInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid thread message",
            report_fields=True,
            count_code_points=True,
        )
        with resource_operation("thread.error.messageFailed", "Failed to create message"):
            row = await self.threads.add_message(thread, session.user_id, message.body)
        if not row:
            raise ApiError(
                404,
                "thread.error.closedOrNotFound",
                "Thread is closed or not found",
            )
        return json_response(row, 201)

    async def edit_message(self, messageId: str, request: Request) -> Response:
        session, message = await self._subject(request, messageId)
        data = await parse_resource_input(
            request,
            ThreadMessageInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid thread message",
            report_fields=True,
            count_code_points=True,
        )
        with resource_operation("thread.error.updateMessageFailed", "Failed to update message"):
            updated = await self.threads.edit_message(message, session.user_id, data.body)
        if not updated:
            raise _not_found()
        return json_response(updated)

    async def delete_message(self, messageId: str, request: Request) -> Response:
        session, message = await self._subject(request, messageId)
        with resource_operation("thread.error.deleteMessageFailed", "Failed to delete message"):
            deleted = await self.threads.delete_message(message, session.user_id)
        if not deleted:
            raise _not_found()
        return Response(status_code=204)

    async def mark_read(self, threadId: str, request: Request) -> Response:
        session, thread = await self._subject(request, threadId)
        data = await parse_resource_input(
            request,
            ReadPosition,
            validation_key="thread.error.missingMessageId",
            message="Message ID is required",
        )
        message = resource_id(data.lastReadMessageId)
        with resource_operation("thread.error.markReadFailed", "Failed to mark thread as read"):
            if not message or not await self.threads.mark_read(
                thread, session.user_id, message
            ):
                raise _not_found()
        return Response(status_code=204)

    async def unread(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        with resource_operation("thread.error.unreadFailed", "Failed to get unread count"):
            return json_response({"count": await self.threads.unread(session.user_id)})
