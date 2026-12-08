"""Subscriber enrollment and token-based confirmation and opt-out."""

import re
import secrets
from datetime import UTC, datetime
from math import floor
from typing import Literal, TypedDict, TypeGuard
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, JsonValue

from molecule_api.config import parse_config_json, parse_config_number
from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.permissions import Permissions
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import can_manage
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Session, Sessions, resource_id
from molecule_api.validation import is_email

type Channel = Literal["email", "sms", "webhook"]
type SubscriberStatus = Literal["pending", "confirmed", "unsubscribed"]
SUBSCRIBER_CHANNELS = ("email", "sms", "webhook")
SUBSCRIBER_STATUSES = ("pending", "confirmed", "unsubscribed")
SUBSCRIBER_PERMISSION_ACTION = "manage"
SUBSCRIBER_PERMISSION_RESOURCE = "subscriber"
SUBSCRIBER_ADMIN_PERMISSION = (
    f"{SUBSCRIBER_PERMISSION_RESOURCE}:{SUBSCRIBER_PERMISSION_ACTION}"
)
CHANNELS = SUBSCRIBER_CHANNELS
STATUSES = SUBSCRIBER_STATUSES
_PHONE = re.compile(r"\+?[1-9][0-9]{6,14}")
_WEBHOOK = re.compile(r"https?://[^\r\n\u2028\u2029]+", re.IGNORECASE | re.ASCII)
_PUBLIC_FIELDS = (
    "id",
    "channel",
    "address",
    "topic",
    "status",
    "confirmedAt",
    "unsubscribedAt",
    "createdAt",
    "updatedAt",
)


def generate_token(byte_length: int = 32) -> str:
    return secrets.token_urlsafe(byte_length)


def is_valid_address(channel: str, address: object) -> bool:
    if not isinstance(address, str) or not address:
        return False
    match channel:
        case "email":
            return is_email(address)
        case "sms":
            return _PHONE.fullmatch(address) is not None
        case "webhook":
            return _WEBHOOK.match(address) is not None
        case _:
            return False


def is_subscriber_channel(value: object) -> TypeGuard[Channel]:
    return isinstance(value, str) and value in SUBSCRIBER_CHANNELS


def is_subscriber_status(value: object) -> TypeGuard[SubscriberStatus]:
    return isinstance(value, str) and value in SUBSCRIBER_STATUSES


async def is_subscriber_admin(
    session: Session | None, permissions: Permissions
) -> bool:
    return bool(
        session is not None
        and session.user_id
        and await can_manage(session, permissions, SUBSCRIBER_PERMISSION_RESOURCE)
    )


def parse_metadata(value: object) -> dict | list | None:
    if isinstance(value, str):
        try:
            value = parse_config_json(value)
        except ValueError:
            return None
    return value if isinstance(value, (dict, list)) else None


def public_subscriber(record: Row) -> Row:
    return {
        **{field: record[field] for field in _PUBLIC_FIELDS},
        "metadata": parse_metadata(record.get("metadata")),
    }


class SubscriberInput(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    channel: object = None
    address: object = None
    topic: object = None
    metadata: JsonValue = None


class SubscriberFilters(TypedDict, total=False):
    channel: str
    status: str
    topic: str


class Subscribers:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def register(
        self,
        channel: str,
        address: str,
        *,
        topic: str | None = None,
        metadata: dict[str, JsonValue] | list[JsonValue] | None = None,
    ) -> Row:
        confirm, unsubscribe = generate_token(), generate_token()
        result = await self.store.database.query(
            """INSERT INTO "subscribers" ("id", "channel", "address", "topic", "confirmToken", "unsubscribeToken", "metadata")
               VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING *""",
            [
                str(uuid4()),
                channel,
                address,
                topic or None,
                confirm,
                unsubscribe,
                metadata,
            ],
        )
        if not result.rows:
            raise ApiError(
                409,
                "subscriber.error.alreadyExists",
                "A subscription already exists for this channel/address/topic",
            )
        return {
            "subscriber": public_subscriber(result.rows[0]),
            "confirmToken": confirm,
            "unsubscribeToken": unsubscribe,
        }

    async def get(self, subscriber_id: str) -> Row | None:
        row = await self.store.find_one("subscribers", id=subscriber_id)
        return public_subscriber(row) if row else None

    async def delete(self, subscriber_id: str) -> bool:
        return bool(await self.store.delete("subscribers", id=subscriber_id))

    async def page(
        self, *, page: float, limit: float, filters: SubscriberFilters
    ) -> Row:
        rows = await self.store.find_many(
            "subscribers",
            order_by=(("createdAt", True), "id"),
            limit=floor(limit),
            offset=min(2**63 - 1, floor((page - 1) * limit)),
            **filters,
        )
        return {
            "data": [public_subscriber(row) for row in rows],
            "total": await self.store.count("subscribers", **filters),
            "page": page,
            "limit": limit,
        }

    async def transition(self, token: str, *, confirm: bool) -> Row:
        field = "confirmToken" if confirm else "unsubscribeToken"
        desired = "confirmed" if confirm else "unsubscribed"
        async with self.store.transaction():
            row = await self.store.find_one_for_update("subscribers", **{field: token})
            if not row:
                key = "invalidToken" if confirm else "unsubscribeTokenInvalid"
                message = (
                    "Invalid or expired confirmation token"
                    if confirm
                    else "Invalid or expired unsubscribe token"
                )
                raise ApiError(404, f"subscriber.error.{key}", message)
            if row["status"] == desired:
                return public_subscriber(row)
            if confirm and row["status"] == "unsubscribed":
                raise ApiError(
                    409,
                    "subscriber.error.alreadyUnsubscribed",
                    "This subscription has been unsubscribed",
                )
            now = datetime.now(UTC)
            data = {
                "status": desired,
                "updatedAt": now,
                ("confirmedAt" if confirm else "unsubscribedAt"): now,
            }
            updated = await self.store.update("subscribers", data, id=row["id"])
            if updated is None:
                raise RuntimeError(
                    "Subscriber disappeared while updating delivery status"
                )
            return public_subscriber(updated)


def _not_found() -> ApiError:
    return ApiError(404, "subscriber.error.notFound", "Subscriber not found")


class SubscriberRoutes:
    def __init__(
        self,
        subscribers: Subscribers,
        sessions: Sessions,
        permissions: Permissions,
        rate_limit: RateLimitProvider | None,
    ) -> None:
        self.subscribers = subscribers
        self.sessions, self.permissions, self.rate_limit = (
            sessions,
            permissions,
            rate_limit,
        )

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/subscribers")
        router.add_api_route("", self.register, methods=["POST"], status_code=201)
        router.add_api_route("/confirm/{token}", self.confirm, methods=["GET"])
        router.add_api_route("/unsubscribe/{token}", self.unsubscribe, methods=["POST"])
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{id}", self.read, methods=["GET"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"], status_code=204)
        return router

    async def _admin(self, request: Request) -> Session:
        session = await self.sessions.authenticate(request)
        if not await is_subscriber_admin(session, self.permissions):
            raise ApiError(
                403,
                "subscriber.error.forbidden",
                "Admin access required to manage subscribers",
            )
        return session

    async def register(self, request: Request) -> Response:
        session = await self._admin(request)
        headers = await resource_rate_limit(
            self.rate_limit,
            "subscriber:subscribe",
            request,
            actor=session.user_id,
            no_store=True,
        )
        with resource_operation(
            "subscriber.error.createFailed",
            "Failed to create subscriber",
            headers=headers,
        ):
            data = await parse_resource_input(
                request,
                SubscriberInput,
                validation_key="subscriber.error.invalidChannel",
                message="channel must be one of: email, sms, webhook",
                empty_as_object=True,
            )
            if not is_subscriber_channel(data.channel):
                raise ApiError(
                    400,
                    "subscriber.error.invalidChannel",
                    "channel must be one of: email, sms, webhook",
                )
            if not isinstance(data.address, str) or not is_valid_address(
                data.channel, data.address
            ):
                raise ApiError(
                    400,
                    "subscriber.error.invalidAddress",
                    "address is not valid for the given channel",
                )
            result = await self.subscribers.register(
                data.channel,
                data.address,
                topic=data.topic if isinstance(data.topic, str) else None,
                metadata=data.metadata
                if isinstance(data.metadata, (dict, list))
                else None,
            )
        response = json_response(result, 201)
        response.headers.update(headers)
        return response

    async def _transition(
        self, token: str, request: Request, confirm: bool
    ) -> Response:
        scope = "subscriber:confirm" if confirm else "subscriber:unsubscribe"
        headers = await resource_rate_limit(
            self.rate_limit, scope, request, None, no_store=True
        )
        key, message = (
            ("confirmFailed", "Failed to confirm subscriber")
            if confirm
            else ("unsubscribeFailed", "Failed to unsubscribe")
        )
        with resource_operation(f"subscriber.error.{key}", message, headers=headers):
            row = await self.subscribers.transition(token, confirm=confirm)
        response = json_response(row)
        response.headers.update(headers)
        return response

    async def confirm(self, token: str, request: Request) -> Response:
        return await self._transition(token, request, True)

    async def unsubscribe(self, token: str, request: Request) -> Response:
        return await self._transition(token, request, False)

    async def list(self, request: Request) -> Response:
        await self._admin(request)
        query = request.query_params
        filters: SubscriberFilters = {}
        channel, status, topic = (
            query.get("channel"),
            query.get("status"),
            query.get("topic"),
        )
        if channel:
            if not is_subscriber_channel(channel):
                raise ApiError(
                    400,
                    "subscriber.error.invalidChannel",
                    "channel must be one of: email, sms, webhook",
                )
            filters["channel"] = channel
        if status:
            if not is_subscriber_status(status):
                raise ApiError(
                    400,
                    "subscriber.error.invalidStatus",
                    "status must be one of: pending, confirmed, unsubscribed",
                )
            filters["status"] = status
        if topic:
            filters["topic"] = topic
        page = max(1, parse_config_number(query.get("page", "")) or 1)
        limit = min(100, max(1, parse_config_number(query.get("limit", "")) or 20))
        with resource_operation(
            "subscriber.error.listFailed", "Failed to list subscribers"
        ):
            result = await self.subscribers.page(
                page=page, limit=limit, filters=filters
            )
        response = json_response(result)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def read(self, id: str, request: Request) -> Response:
        await self._admin(request)
        normalized = resource_id(id)
        with resource_operation(
            "subscriber.error.readFailed", "Failed to read subscriber"
        ):
            row = await self.subscribers.get(normalized) if normalized else None
        if row is None:
            raise _not_found()
        response = json_response(row)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def delete(self, id: str, request: Request) -> Response:
        await self._admin(request)
        normalized = resource_id(id)
        with resource_operation(
            "subscriber.error.deleteFailed", "Failed to delete subscriber"
        ):
            if not normalized or not await self.subscribers.delete(normalized):
                raise _not_found()
        return Response(status_code=204)
