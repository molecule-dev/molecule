"""Direct messages, canonical participant pairs, and private realtime events."""

import json
import logging
from datetime import UTC, datetime
from typing import Annotated
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.realtime import JoinRequest, Realtime
from molecule_api.session import Sessions, resource_id

_THREADS = "message_threads"
_MESSAGES = "messages"
_ROOM_PREFIX = "thread:"
_ORDER = (("createdAt", True), ("id", True))
_VALIDATION_KEY = "message.error.validationFailed"
logger = logging.getLogger(__name__)


def _timestamp() -> datetime:
    now = datetime.now(UTC)
    return now.replace(microsecond=now.microsecond // 1000 * 1000)


class ParticipantsInput(BaseModel):
    model_config = ConfigDict(strict=True)
    participantId: Annotated[str, StringConstraints(min_length=1, max_length=255)]


class Attachment(BaseModel):
    model_config = ConfigDict(strict=True)
    url: Annotated[str, StringConstraints(min_length=1, max_length=2048)]
    mime: Annotated[str, StringConstraints(min_length=1, max_length=255)]

    @field_validator("url")
    @classmethod
    def absolute_url(cls, value: str) -> str:
        parsed = urlsplit(value)
        if not parsed.scheme or (
            parsed.scheme in {"http", "https"} and not parsed.hostname
        ):
            raise ValueError("Expected an absolute attachment URL")
        return value


class MessageBody(BaseModel):
    model_config = ConfigDict(strict=True)
    body: Annotated[str, StringConstraints(min_length=1, max_length=10_000)]

    @field_validator("body")
    @classmethod
    def non_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Message body must be non-empty")
        return value


class MessageInput(MessageBody):
    attachments: list[Attachment] = Field(default_factory=list, max_length=20)


def _attachment_list(row: Row) -> Row:
    serialized = row["attachments"]
    return {
        **row,
        "attachments": json.loads(serialized)
        if isinstance(serialized, str)
        else serialized,
    }


def _thread_not_found() -> ApiError:
    return ApiError(404, "message.error.threadNotFound", "Thread not found")


def _message_not_found() -> ApiError:
    return ApiError(
        404, "message.error.messageNotFound", "Message not found or not editable"
    )


def _counter(thread: Row, user_id: str) -> tuple[str, str]:
    if thread["participantAId"] == user_id:
        return "unreadCountA", "unreadCountB"
    if thread["participantBId"] == user_id:
        return "unreadCountB", "unreadCountA"
    raise ApiError(
        403, "message.error.notParticipant", "You are not a participant in this thread"
    )


class DirectMessages:
    def __init__(self, store: DataStore, realtime: Realtime) -> None:
        self.store, self.realtime = store, realtime

    def restrict_realtime(self, sessions: Sessions) -> None:
        async def may_join(request: JoinRequest) -> bool:
            if not request["room"].startswith(_ROOM_PREFIX):
                return True
            thread_id = resource_id(request["room"][len(_ROOM_PREFIX) :])
            if thread_id is None:
                return False
            try:
                session = await sessions.authenticate_realtime(request)
                await self.thread(thread_id, session.user_id)
            except ApiError:
                return False
            return True

        self.realtime.on_join_request(may_join)

    async def _emit(self, thread_id: str, event: str, payload: Row) -> None:
        if not self.realtime.has_provider():
            return
        if not callable(getattr(self.realtime.get_provider(), "on_join_request", None)):
            return
        try:
            await self.realtime.broadcast(_ROOM_PREFIX + thread_id, event, payload)
        except LookupError:
            # Providers without any subscribers need not keep a room alive.
            pass
        except Exception:  # noqa: BLE001 - never log message or attachment details
            logger.warning("Direct message realtime delivery failed")

    async def create(self, participant: str, other: str) -> Row:
        if participant == other:
            raise ApiError(
                400, "message.error.selfThread", "Cannot start a thread with yourself"
            )
        first, second = sorted((participant, other))
        return await self.store.create(
            _THREADS,
            {"id": str(uuid4()), "participantAId": first, "participantBId": second},
            unique=("participantAId", "participantBId"),
        )

    async def thread(self, thread_id: str, user_id: str, *, lock: bool = False) -> Row:
        find = self.store.find_one_for_update if lock else self.store.find_one
        normalized = resource_id(thread_id)
        thread = await find(_THREADS, id=normalized) if normalized else None
        if thread is None:
            raise _thread_not_found()
        _counter(thread, user_id)
        return thread

    async def threads(self, user_id: str, *, limit: int, offset: int) -> list[Row]:
        result = await self.store.database.query(
            """SELECT * FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1
               ORDER BY "lastMessageAt" DESC NULLS LAST, "id" DESC LIMIT $2 OFFSET $3""",
            (user_id, limit, offset),
        )
        return result.rows

    async def unread(self, user_id: str) -> int:
        result = await self.store.database.query(
            """SELECT COALESCE(SUM(CASE WHEN "participantAId" = $1
                 THEN "unreadCountA" ELSE "unreadCountB" END), 0) AS total FROM "message_threads"
               WHERE "participantAId" = $1 OR "participantBId" = $1""",
            (user_id,),
        )
        return int(result.rows[0]["total"])

    async def list_messages(
        self,
        thread_id: str,
        user_id: str,
        *,
        limit: int,
        before: datetime | None,
    ) -> list[Row]:
        thread = await self.thread(thread_id, user_id)
        rows = await self.store.find_many(
            _MESSAGES,
            threadId=thread["id"],
            order_by=_ORDER,
            limit=limit,
            before={"createdAt": before} if before else None,
        )
        return [_attachment_list(row) for row in rows]

    async def send(self, thread_id: str, sender: str, message: MessageInput) -> Row:
        async with self.store.transaction():
            thread = await self.thread(thread_id, sender, lock=True)
            _, recipient = _counter(thread, sender)
            now = _timestamp()
            row = await self.store.create(
                _MESSAGES,
                {
                    "id": str(uuid4()),
                    "threadId": thread["id"],
                    "senderId": sender,
                    **message.model_dump(),
                    "createdAt": now,
                },
            )
            await self.store.update(
                _THREADS,
                {
                    "lastMessageAt": now,
                    "updatedAt": now,
                    recipient: thread[recipient] + 1,
                },
                id=thread["id"],
            )
        normalized = _attachment_list(row)
        await self._emit(thread["id"], "message:sent", normalized)
        return normalized

    async def mark_read(self, thread_id: str, reader_id: str) -> None:
        async with self.store.transaction():
            thread = await self.thread(thread_id, reader_id, lock=True)
            field, _ = _counter(thread, reader_id)
            now = _timestamp()
            await self.store.update(
                _THREADS, {field: 0, "updatedAt": now}, id=thread["id"]
            )
        await self._emit(
            thread["id"],
            "message:read",
            {"threadId": thread["id"], "readerId": reader_id, "readAt": now},
        )

    async def count_messages(self, thread_id: str) -> int:
        identifier = resource_id(thread_id)
        return (
            await self.store.count(_MESSAGES, threadId=identifier) if identifier else 0
        )

    async def edit(self, message_id: str, sender: str, body: str) -> Row:
        identifier = resource_id(message_id)
        row = (
            await self.store.update(
                _MESSAGES,
                {"body": body, "editedAt": _timestamp()},
                id=identifier,
                senderId=sender,
                deletedAt=None,
            )
            if identifier
            else None
        )
        if row is None:
            raise _message_not_found()
        return _attachment_list(row)

    async def delete(self, message_id: str, sender: str) -> None:
        identifier = resource_id(message_id)
        row = (
            await self.store.update(
                _MESSAGES,
                {"body": "", "attachments": [], "deletedAt": _timestamp()},
                id=identifier,
                senderId=sender,
                deletedAt=None,
            )
            if identifier
            else None
        )
        if row is None:
            raise _message_not_found()


class DirectMessageRoutes:
    def __init__(self, messages: DirectMessages, sessions: Sessions) -> None:
        self.messages, self.sessions = messages, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/message-threads")
        router.add_api_route("", self.create_thread, methods=["POST"])
        router.add_api_route("", self.list_threads, methods=["GET"])
        router.add_api_route("/unread-count", self.unread, methods=["GET"])
        router.add_api_route("/{thread_id}", self.read_thread, methods=["GET"])
        router.add_api_route(
            "/{thread_id}/messages", self.list_messages, methods=["GET"]
        )
        router.add_api_route("/{thread_id}/messages", self.send, methods=["POST"])
        router.add_api_route("/{thread_id}/read", self.mark_read, methods=["POST"])
        router.add_api_route("/messages/{message_id}", self.edit, methods=["PATCH"])
        router.add_api_route("/messages/{message_id}", self.delete, methods=["DELETE"])
        return router

    async def create_thread(self, request: Request) -> Response:
        user = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            ParticipantsInput,
            validation_key=_VALIDATION_KEY,
            message="Participant ID is required",
        )
        participant = resource_id(data.participantId)
        if participant is None:
            raise ApiError(400, _VALIDATION_KEY, "Participant ID is invalid")
        return json_response(await self.messages.create(user.user_id, participant), 201)

    async def list_threads(self, request: Request) -> Response:
        user = await self.sessions.authenticate(request)
        page = resource_pagination(request, default_limit=50)
        data = await self.messages.threads(
            user.user_id,
            limit=min(200, page["limit"]),
            offset=page["offset"],
        )
        return json_response({"data": data, **page})

    async def unread(self, request: Request) -> Response:
        user = await self.sessions.authenticate(request)
        return json_response({"unreadCount": await self.messages.unread(user.user_id)})

    async def read_thread(self, request: Request, thread_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        return json_response(await self.messages.thread(thread_id, user.user_id))

    async def list_messages(self, request: Request, thread_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        limit = resource_pagination(request, default_limit=50)["limit"]
        cursor = request.query_params.get("before", "")
        before = None
        if cursor:
            try:
                parsed = datetime.fromisoformat(cursor)
                before = (
                    parsed.astimezone(UTC)
                    if parsed.tzinfo
                    else parsed.replace(tzinfo=UTC)
                )
            except ValueError as error:
                raise ApiError(
                    400, _VALIDATION_KEY, "Invalid message timestamp"
                ) from error
        data = await self.messages.list_messages(
            thread_id,
            user.user_id,
            limit=min(200, limit),
            before=before,
        )
        return json_response({"data": data, "limit": limit})

    async def send(self, request: Request, thread_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        message = await parse_resource_input(
            request,
            MessageInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid message",
        )
        return json_response(
            await self.messages.send(thread_id, user.user_id, message), 201
        )

    async def mark_read(self, request: Request, thread_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        await self.messages.mark_read(thread_id, user.user_id)
        return Response(status_code=204)

    async def edit(self, request: Request, message_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        message = await parse_resource_input(
            request,
            MessageBody,
            validation_key=_VALIDATION_KEY,
            message="Invalid message body",
        )
        return json_response(
            await self.messages.edit(message_id, user.user_id, message.body)
        )

    async def delete(self, request: Request, message_id: str) -> Response:
        user = await self.sessions.authenticate(request)
        await self.messages.delete(message_id, user.user_id)
        return Response(status_code=204)
