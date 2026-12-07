"""Subscriber enrollment and token-based confirmation and opt-out."""

import json
import logging
import re
import secrets
from datetime import UTC, datetime
from math import ceil
from typing import Literal, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, JsonValue

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.permissions import Permissions
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import can_manage
from molecule_api.session import Session, Sessions, resource_id

logger = logging.getLogger(__name__)
type Channel = Literal["email", "sms", "webhook"]
type SubscriberStatus = Literal["pending", "confirmed", "unsubscribed"]
CHANNELS = ("email", "sms", "webhook")
STATUSES = ("pending", "confirmed", "unsubscribed")
_ADDRESS_PATTERNS = {
    "email": re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+"),
    "sms": re.compile(r"\+?[1-9][0-9]{6,14}"),
    "webhook": re.compile(r"https?://.+", re.IGNORECASE),
}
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
    pattern = _ADDRESS_PATTERNS.get(channel)
    return bool(pattern and isinstance(address, str) and pattern.fullmatch(address))


def parse_metadata(value: object) -> dict | list | None:
    if isinstance(value, str):
        try:
            value = json.loads(value)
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
    metadata: dict[str, JsonValue] | None = None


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
        metadata: dict[str, JsonValue] | None = None,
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

    async def page(self, *, page: int, limit: int, filters: SubscriberFilters) -> Row:
        rows = await self.store.find_many(
            "subscribers",
            order_by=(("createdAt", True), "id"),
            limit=limit,
            offset=(page - 1) * limit,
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
                    else "Invalid unsubscribe token"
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
        if not await can_manage(session, self.permissions, "subscriber"):
            raise ApiError(
                403,
                "subscriber.error.forbidden",
                "Admin access required to manage subscribers",
            )
        return session

    async def _limited(
        self, request: Request, route: str, actor: str | None = None
    ) -> dict[str, str]:
        headers = {"Cache-Control": "no-store"}
        if self.rate_limit is None:
            return headers
        address = request.client.host if request.client else "unknown"
        subject = f"actor:{actor}" if actor else f"ip:{address}"
        try:
            result = await self.rate_limit.consume(
                f"resource:subscriber:{route}:{subject}"
            )
        except Exception:  # noqa: BLE001 - mirror the shared resource limiter's fail-open behavior
            logger.warning("Subscriber rate-limit check unavailable")
            return headers
        headers.update(
            {
                "RateLimit-Limit": str(result.total),
                "RateLimit-Remaining": str(result.remaining),
                "RateLimit-Reset": str(ceil(result.reset_at.timestamp())),
            }
        )
        if not result.allowed:
            headers["Retry-After"] = str(result.retry_after or 1)
            raise ApiError(
                429,
                "rateLimit.error.tooManyRequests",
                "Too many requests. Please try again later.",
                headers=headers,
            )
        return headers

    async def register(self, request: Request) -> Response:
        session = await self._admin(request)
        headers = await self._limited(request, "subscribe", session.user_id)
        try:
            data = await parse_resource_input(
                request,
                SubscriberInput,
                validation_key="subscriber.error.invalidChannel",
                message="Invalid subscriber input",
            )
            if not isinstance(data.channel, str) or data.channel not in CHANNELS:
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
                metadata=data.metadata,
            )
        except ApiError as error:
            error.headers = {**headers, **(error.headers or {})}
            raise
        response = json_response(result, 201)
        response.headers.update(headers)
        return response

    async def _transition(
        self, token: str, request: Request, confirm: bool
    ) -> Response:
        headers = await self._limited(request, "confirm" if confirm else "unsubscribe")
        try:
            row = await self.subscribers.transition(token, confirm=confirm)
        except ApiError as error:
            error.headers = {**headers, **(error.headers or {})}
            raise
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
            if channel not in CHANNELS:
                raise ApiError(
                    400, "subscriber.error.invalidChannel", "Invalid subscriber channel"
                )
            filters["channel"] = channel
        if status:
            if status not in STATUSES:
                raise ApiError(
                    400, "subscriber.error.invalidStatus", "Invalid subscriber status"
                )
            filters["status"] = status
        if topic is not None:
            filters["topic"] = topic
        number = query.get("page", "")
        page = max(1, int(number[:10])) if re.fullmatch(r"[+-]?[0-9]+", number) else 1
        limit = resource_pagination(request, max_limit=100)["limit"]
        result = await self.subscribers.page(page=page, limit=limit, filters=filters)
        response = json_response(result)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def read(self, id: str, request: Request) -> Response:
        await self._admin(request)
        normalized = resource_id(id)
        row = await self.subscribers.get(normalized) if normalized else None
        if row is None:
            raise _not_found()
        response = json_response(row)
        response.headers["Cache-Control"] = "no-store"
        return response

    async def delete(self, id: str, request: Request) -> Response:
        await self._admin(request)
        normalized = resource_id(id)
        if not normalized or not await self.subscribers.delete(normalized):
            raise _not_found()
        return Response(status_code=204)
