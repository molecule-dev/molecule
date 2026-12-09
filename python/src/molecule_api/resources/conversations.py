"""Owner-scoped project conversations and streamed AI responses."""

import json
import logging
from collections.abc import AsyncIterator, Mapping
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, JsonValue, StringConstraints

from molecule_api.ai import (
    AI,
    ChatMessage,
    ChatParams,
    ContentBlock,
    MediaBlock,
    TokenUsage,
)
from molecule_api.analytics import Analytics
from molecule_api.database import DataStore, Row, json_object
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions, resource_id

_TABLE = "conversations"
_ORDER = ("createdAt", "id")
_PATH = "/projects/{project_id}/chat"
logger = logging.getLogger(__name__)


class ChatAttachment(BaseModel):
    model_config = ConfigDict(strict=True)
    mediaType: str
    data: str
    filename: str | None = None

    def block(self) -> ContentBlock:
        kind: Literal["image", "audio", "video", "document"]
        if self.mediaType.startswith("image/"):
            kind = "image"
        elif self.mediaType.startswith("audio/"):
            kind = "audio"
        elif self.mediaType.startswith("video/"):
            kind = "video"
        elif self.mediaType == "application/pdf":
            kind = "document"
        else:
            label = self.filename if self.filename is not None else self.mediaType
            return {
                "type": "text",
                "text": f"[Unsupported attachment: {label}]",
            }
        block: MediaBlock = {
            "type": kind,
            "mediaType": self.mediaType,
            "data": self.data,
        }
        if kind == "document" and self.filename is not None:
            block["filename"] = self.filename
        return block


class ChatInput(BaseModel):
    model_config = ConfigDict(strict=True)
    message: Annotated[str, StringConstraints(min_length=1)]
    model: str | None = None
    attachments: list[ChatAttachment] = Field(default_factory=list)


class ContextInput(BaseModel):
    model_config = ConfigDict(strict=True)
    aiContext: dict[str, JsonValue] = Field(default_factory=dict)


def _timestamp() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _messages(row: Row) -> list[Row]:
    messages = row["messages"]
    try:
        messages = json.loads(messages) if isinstance(messages, str) else messages
    except ValueError:
        return []
    return messages if isinstance(messages, list) else []


def _decoded(row: Row) -> Row:
    return {
        **row,
        "messages": _messages(row),
        "aiContext": json_object(row["aiContext"]),
    }


def _frame(data: Mapping[str, object]) -> str:
    return (
        "data: " + json.dumps(data, separators=(",", ":"), ensure_ascii=False) + "\n\n"
    )


def _forbidden() -> ApiError:
    return ApiError(403, "conversation.error.forbidden", "Access denied")


def _not_found() -> ApiError:
    return ApiError(404, "conversation.error.notFound", "No conversation found")


class Conversations:
    def __init__(self, store: DataStore, analytics: Analytics) -> None:
        self.store, self.analytics = store, analytics

    async def get(self, project_id: str) -> Row | None:
        rows = await self.store.find_many(
            _TABLE,
            projectId=project_id,
            order_by=_ORDER,
            limit=1,
        )
        return _decoded(rows[0]) if rows else None

    async def begin(self, project_id: str, user_id: str, text: str) -> Row:
        message = {"role": "user", "content": text, "timestamp": _timestamp()}
        async with self.store.transaction():
            if not await self.store.find_one_for_update(
                "projects", id=project_id, userId=user_id
            ):
                raise _forbidden()
            row = await self.get(project_id)
            if not row:
                return _decoded(
                    await self.store.create(
                        _TABLE,
                        {
                            "projectId": project_id,
                            "messages": [message],
                            "aiContext": {},
                        },
                    )
                )
            current = await self.store.find_one_for_update(
                _TABLE,
                id=row["id"],
                projectId=project_id,
            )
            if current is None:
                raise _not_found()
            updated = await self.store.update(
                _TABLE,
                {
                    "messages": [*_messages(current), message],
                    "updatedAt": datetime.now(UTC),
                },
                id=row["id"],
                projectId=project_id,
            )
            if updated is None:
                raise _not_found()
            return _decoded(updated)

    async def record_response(
        self,
        row: Row,
        content: str,
        tool_calls: list[Row],
    ) -> None:
        message: Row = {
            "role": "assistant",
            "content": content,
            "timestamp": _timestamp(),
        }
        if tool_calls:
            message["toolCalls"] = tool_calls
        async with self.store.transaction():
            current = await self.store.find_one_for_update(
                _TABLE,
                id=row["id"],
                projectId=row["projectId"],
            )
            if current is not None:
                await self.store.update(
                    _TABLE,
                    {
                        "messages": [*_messages(current), message],
                        "updatedAt": datetime.now(UTC),
                    },
                    id=row["id"],
                    projectId=row["projectId"],
                )

    async def context(self, project_id: str, patch: ContextInput) -> Row:
        row = await self.get(project_id)
        if row is None:
            raise _not_found()
        updated = await self.store.update(
            _TABLE,
            {**patch.model_dump(exclude_unset=True), "updatedAt": datetime.now(UTC)},
            id=row["id"],
            projectId=project_id,
        )
        if updated is None:
            raise _not_found()
        return _decoded(updated)

    async def clear(
        self, project_id: str, user_id: str, requested: str | None
    ) -> str | None:
        async with self.store.transaction():
            if not await self.store.find_one_for_update(
                "projects", id=project_id, userId=user_id
            ):
                raise _forbidden()
            if requested:
                identifier = resource_id(requested)
            else:
                rows = await self.store.find_many(_TABLE, projectId=project_id, limit=2)
                if len(rows) > 1:
                    raise ApiError(
                        400,
                        "conversation.error.idRequired",
                        "conversationId is required when the project has more than one conversation",
                    )
                identifier = rows[0]["id"] if rows else None
            if identifier and await self.store.delete(
                _TABLE, id=identifier, projectId=project_id
            ):
                return identifier
        return None

    async def track(
        self,
        name: str,
        project_id: str,
        conversation_id: str,
        **properties: object,
    ) -> None:
        if self.analytics.has_provider():
            try:
                await self.analytics.track(
                    {
                        "name": name,
                        "properties": {
                            "projectId": project_id,
                            "conversationId": conversation_id,
                            **properties,
                        },
                    }
                )
            except Exception:  # noqa: BLE001 - omit provider and private conversation details
                logger.debug("Conversation analytics delivery failed")


class ConversationRoutes:
    def __init__(
        self,
        service: Conversations,
        sessions: Sessions,
        ai: AI,
        rate_limit: RateLimitProvider | None = None,
    ) -> None:
        self.service, self.sessions, self.ai, self.rate_limit = (
            service,
            sessions,
            ai,
            rate_limit,
        )

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route(_PATH, self.chat, methods=["POST"])
        router.add_api_route(_PATH, self.history, methods=["GET"])
        router.add_api_route(_PATH, self.clear, methods=["DELETE"])
        return router

    async def _owner(self, request: Request, project_id: str) -> tuple[str, str]:
        try:
            user = await self.sessions.authenticate(request)
        except ApiError as error:
            if error.status == 401:
                raise ApiError(
                    401, "conversation.error.unauthorized", "Unauthorized"
                ) from None
            raise
        identifier = resource_id(project_id)
        if identifier is None or not await self.service.store.find_one(
            "projects",
            id=identifier,
            userId=user.user_id,
        ):
            raise _forbidden()
        return identifier, user.user_id

    async def history(self, request: Request, project_id: str) -> Response:
        identifier, _ = await self._owner(request, project_id)
        row = await self.service.get(identifier)
        return json_response({"messages": row["messages"] if row else []})

    async def read(self, request: Request, project_id: str) -> Response:
        identifier, _ = await self._owner(request, project_id)
        row = await self.service.get(identifier)
        if row is None:
            raise _not_found()
        return json_response(row)

    async def update(self, request: Request, project_id: str) -> Response:
        identifier, _ = await self._owner(request, project_id)
        data = await parse_resource_input(
            request,
            ContextInput,
            validation_key="conversation.error.invalidContext",
            message="Invalid AI context",
        )
        row = await self.service.context(identifier, data)
        await self.service.track("conversation.context_updated", identifier, row["id"])
        return json_response(row)

    async def clear(self, request: Request, project_id: str) -> Response:
        identifier, user_id = await self._owner(request, project_id)
        cleared = await self.service.clear(
            identifier,
            user_id,
            request.query_params.get("conversationId"),
        )
        if cleared:
            await self.service.track("conversation.cleared", identifier, cleared)
        return Response(status_code=204)

    async def chat(self, request: Request, project_id: str) -> Response:
        identifier, user_id = await self._owner(request, project_id)
        limits = await resource_rate_limit(
            self.rate_limit,
            "ai-conversation:chat",
            request,
            user_id,
        )
        data = await parse_resource_input(
            request,
            ChatInput,
            validation_key="conversation.error.messageRequired",
            message="message is required",
        )
        row = await self.service.begin(identifier, user_id, data.message)
        await self.service.track("conversation.message_sent", identifier, row["id"])
        return StreamingResponse(
            self._stream(row, data),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", **limits},
        )

    async def _stream(self, row: Row, data: ChatInput) -> AsyncIterator[str]:
        project_id, conversation_id = row["projectId"], row["id"]
        yield _frame({"type": "conversation", "id": conversation_id})
        provider = self.ai.get_provider()
        if provider is None:
            yield _frame(
                {
                    "type": "error",
                    "message": "AI provider not configured",
                    "errorKey": "conversation.error.aiNotConfigured",
                }
            )
            yield _frame({"type": "done"})
            return
        messages: list[ChatMessage] = [
            {"role": item["role"], "content": item["content"]}
            for item in row["messages"]
        ]
        if data.attachments:
            messages[-1]["content"] = [
                {"type": "text", "text": data.message},
                *(attachment.block() for attachment in data.attachments),
            ]
        params: ChatParams = {"messages": messages, "stream": True}
        system = row["aiContext"].get("system")
        if isinstance(system, str):
            params["system"] = system
        if data.model:
            params["model"] = data.model
        assistant_parts: list[str] = []
        tools: list[Row] = []
        usage: TokenUsage | None = None
        try:
            async for event in provider.chat(params):
                if event["type"] == "text":
                    assistant_parts.append(event["content"])
                elif event["type"] == "tool_use":
                    tools.append(
                        {
                            "id": event["id"],
                            "name": event["name"],
                            "input": event["input"],
                        }
                    )
                elif event["type"] in {"done", "usage"}:
                    usage = event.get("usage") or usage
                if event["type"] in {"text", "tool_use", "done", "error"}:
                    yield _frame(event)
        except Exception:  # noqa: BLE001 - provider exception details may include sensitive input
            await self.service.track(
                "conversation.ai_error", project_id, conversation_id
            )
            yield _frame(
                {
                    "type": "error",
                    "message": "AI streaming error",
                    "errorKey": "conversation.error.streamError",
                }
            )
        if usage and (usage.get("inputTokens") or usage.get("outputTokens")):
            await self.service.track(
                "conversation.ai_response",
                project_id,
                conversation_id,
                model=data.model,
                inputTokens=usage.get("inputTokens", 0),
                outputTokens=usage.get("outputTokens", 0),
                toolCallCount=len(tools),
            )
        if assistant_parts or tools:
            await self.service.record_response(row, "".join(assistant_parts), tools)
        yield _frame({"type": "done"})
