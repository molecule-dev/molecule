"""Routes for a user's active devices and push subscription data."""

import json
from datetime import UTC, datetime

from fastapi import APIRouter, Request, Response

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.i18n import I18nProvider
from molecule_api.logger import Logs
from molecule_api.push_notifications import PushNotifications
from molecule_api.resources.device_schema import DeviceUpdate
from molecule_api.resources.device_service import DeviceService
from molecule_api.session import Session, Sessions, resource_id, unauthorized


def _wire(row: Row) -> Row:
    props = dict(row)
    if isinstance(props.get("pushSubscription"), str):
        props["pushSubscription"] = json.loads(props["pushSubscription"])
    if props.get("hasPushSubscription") is not None:
        props["hasPushSubscription"] = bool(props["hasPushSubscription"])
    return props


def _boundaries(request: Request, direction: str) -> dict:
    result = {}
    for field in ("createdAt", "updatedAt"):
        value = request.query_params.get(f"{direction}[{field}]")
        if value:
            try:
                bound = datetime.fromisoformat(value)
            except ValueError:
                raise ApiError(
                    400, "device.error.badRequest", "Invalid pagination cursor."
                ) from None
            result[field] = (
                bound.astimezone(UTC) if bound.tzinfo else bound.replace(tzinfo=UTC)
            )
    return result


class DeviceRoutes:
    """List, read, update, and revoke devices through the bonded store."""

    def __init__(
        self, store: DataStore, sessions: Sessions, service: DeviceService | None = None
    ) -> None:
        self.store = store
        self.sessions = sessions
        self.service = (
            service if service is not None else DeviceService(store, BondRegistry())
        )

    def router(self) -> APIRouter:
        """Mount the routes whose methods require an owning user session."""
        router = APIRouter()
        router.add_api_route("/devices", self.list, methods=["GET"])
        router.add_api_route("/devices/{id}", self.read, methods=["GET"])
        router.add_api_route("/devices/{id}", self.update, methods=["PATCH"])
        router.add_api_route("/devices/{id}", self.delete, methods=["DELETE"])
        return router

    async def list(self, request: Request) -> Response:
        """Return the authenticated user's devices with the current one first."""
        session = await self.sessions.authenticate(request)
        order = (
            "createdAt"
            if request.query_params.get("orderBy") == "createdAt"
            else "updatedAt"
        )
        raw_limit = request.query_params.get("limit", "100")
        try:
            limit = min(500, max(1, int(raw_limit) or 100))
        except ValueError:
            limit = 100
        rows = await self.store.find_many(
            "devices",
            userId=session.user_id,
            order_by=order,
            limit=limit,
            descending=request.query_params.get("orderDirection") != "asc",
            before=_boundaries(request, "before"),
            after=_boundaries(request, "after"),
        )
        devices = [_wire(row) for row in rows]
        for index, device in enumerate(devices):
            if device["id"] == session.device_id:
                device["isCurrent"] = True
                devices.insert(0, devices.pop(index))
                break
        return json_response(devices)

    async def _owned(self, request: Request, id: str) -> tuple[Session, Row]:
        session = await self.sessions.authenticate(request)
        normalized = resource_id(id)
        device = (
            await self.store.find_one("devices", id=normalized, userId=session.user_id)
            if normalized
            else None
        )
        if device is None:
            raise unauthorized()
        return session, device

    async def read(self, request: Request, id: str) -> Response:
        """Read a device owned by the caller."""
        _, device = await self._owned(request, id)
        return json_response({"props": _wire(device)})

    async def update(self, request: Request, id: str, body: DeviceUpdate) -> Response:
        """Update the device's allowed fields."""
        session, device = await self._owned(request, id)
        props = await self.store.update(
            "devices",
            {**body.model_dump(exclude_unset=True), "updatedAt": datetime.now(UTC)},
            id=device["id"],
            userId=session.user_id,
        )
        if props is None:
            raise ApiError(404, "device.error.notFound", "Device not found.")
        return json_response({"props": _wire(props)})

    async def delete(self, request: Request, id: str) -> Response:
        """Revoke a device and invalidate every token associated with it."""
        session, device = await self._owned(request, id)
        if not await self.service.revoke_owned(device["id"], session.user_id):
            raise ApiError(404, "device.error.notFound", "Device not found.")
        response = json_response({"props": {"id": device["id"]}})
        if device["id"] == session.device_id:
            self.sessions.clear(response)
        return response


def device_push_router(bonds: BondRegistry) -> APIRouter:
    """Expose only the public subscription key through the currently bonded provider."""
    router = APIRouter()
    push = PushNotifications(bonds)
    logs = Logs(bonds)

    @router.get("/devices/push/public-key")
    async def public_key() -> Response:
        configured = push.has_provider()
        if configured:
            try:
                if key := await push.fetch_public_key():
                    return json_response({"publicKey": key})
            except Exception as error:  # noqa: BLE001 - the vendor may be unavailable during key lookup
                logs.error(
                    f"Device push public key lookup failed ({type(error).__name__})"
                )
        key = "device.error.pushNotConfigured"
        message = "Push notifications are not configured on this server."
        i18n = bonds.get("i18n")
        if isinstance(i18n, I18nProvider):
            message = i18n.translate(key, default=message)
        return json_response(
            {"error": message, "errorKey": key}, 503 if configured else 404
        )

    return router
