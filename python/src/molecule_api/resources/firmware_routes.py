"""FastAPI routes for private firmware releases and authorized status reports."""

from collections.abc import Awaitable, Callable
from typing import Annotated, cast
from urllib.parse import urlsplit

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    Field,
    StringConstraints,
    field_validator,
)

from molecule_api.http import ApiError, json_response
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.request_validation import (
    coerce_numeric_query,
    validate_body,
    validate_query,
)
from molecule_api.resources.device_tokens import DeviceTokens
from molecule_api.resources.firmware import (
    Firmware,
    FirmwareCreate,
    FirmwareDeviceIdentity,
    FirmwareRolloutError,
    FirmwareStatus,
    RolloutStatus,
    RolloutStrategy,
    RolloutTaskStatus,
)
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions

FirmwareDeviceAuthorizer = Callable[[Request], Awaitable[FirmwareDeviceIdentity | None]]
Nonempty = Annotated[str, StringConstraints(min_length=1)]
Integer = Annotated[int, BeforeValidator(coerce_numeric_query)]


class FirmwareError(ApiError):
    def response(self):
        response = json_response({"error": str(self)}, self.status)
        response.headers.update(self.headers or {})
        return response


class FirmwareFields(BaseModel):
    release_notes: str = ""
    download_url: str | None = None
    checksum: str | None = None
    file_size: Annotated[Integer, Field(ge=0)] = 0

    @field_validator("download_url")
    @classmethod
    def valid_url(cls, value: str | None) -> str | None:
        if value is not None:
            parsed = urlsplit(value)
            if not parsed.scheme or (
                parsed.scheme in {"http", "https", "ftp"} and not parsed.hostname
            ):
                raise ValueError("Expected an absolute download URL.")
        return value


class CreateFirmware(FirmwareFields):
    version: Nonempty
    device_type: Nonempty


class UpdateFirmware(FirmwareFields):
    status: FirmwareStatus | None = None

    @field_validator("status", mode="before")
    @classmethod
    def valid_status(cls, value: object) -> object:
        if value is None:
            raise ValueError("Expected a firmware status.")
        return value


class FirmwarePage(BaseModel):
    page: Annotated[Integer, Field(gt=0)] = 1
    limit: Annotated[Integer, Field(gt=0, le=500)] = 50


class FirmwareList(FirmwarePage):
    device_type: str | None = None
    status: FirmwareStatus | None = None


class RolloutList(FirmwarePage):
    firmware_id: str | None = None
    status: RolloutStatus | None = None


class CreateRollout(BaseModel):
    firmware_id: Nonempty
    device_ids: list[str] = Field(default_factory=list)
    fleet_id: str | None = None
    strategy: RolloutStrategy = "immediate"


class DeviceReport(BaseModel):
    status: RolloutTaskStatus
    error_message: str | None = None


def device_token_authorizer(
    firmware: Firmware, tokens: DeviceTokens
) -> FirmwareDeviceAuthorizer:
    async def authorize(request: Request) -> FirmwareDeviceIdentity | None:
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            return None
        verified = await tokens.verify(token)
        if not verified or "firmware:device-status" not in verified["scopes"]:
            return None
        device = str(verified["device_id"])
        if (owner := await firmware.devices.owner_id(device)) is None:
            return None
        await tokens.record_use(
            verified["id"], request.client.host if request.client else None
        )
        return FirmwareDeviceIdentity(device, owner)

    return authorize


async def _query[T: FirmwarePage](model: type[T], request: Request) -> T:
    return cast(T, (await validate_query(model)(request)).query)


async def _body[T: BaseModel](request: Request, model: type[T]) -> T:
    return cast(T, (await validate_body(model)(request)).body)


def _missing() -> FirmwareError:
    return FirmwareError(404, "firmware.notFound", "Firmware version not found.")


class FirmwareRoutes:
    def __init__(
        self,
        firmware: Firmware,
        sessions: Sessions,
        authorize_device: FirmwareDeviceAuthorizer,
        rate_limit: RateLimitProvider | None = None,
    ) -> None:
        self._firmware = firmware
        self._sessions = sessions
        self._authorize_device = authorize_device
        self._rate_limit = rate_limit

    async def _owner(self, request: Request) -> str:
        try:
            return (await self._sessions.authenticate(request)).user_id
        except ApiError as error:
            if error.status != 401:
                raise
            raise FirmwareError(401, "auth.unauthorized", "Unauthorized") from None

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/firmware")
        router.add_api_route("", self.list_firmware, methods=["GET"])
        router.add_api_route(
            "", self.create_firmware, methods=["POST"], status_code=201
        )
        router.add_api_route("/rollouts/list", self.list_rollouts, methods=["GET"])
        router.add_api_route(
            "/rollouts", self.create_rollout, methods=["POST"], status_code=201
        )
        router.add_api_route(
            "/rollouts/{rollout_id}/devices/{device_id}/status",
            self.set_status,
            methods=["POST"],
        )
        router.add_api_route("/{firmware_id}", self.get_firmware, methods=["GET"])
        router.add_api_route("/{firmware_id}", self.update_firmware, methods=["PUT"])
        router.add_api_route(
            "/{firmware_id}/publish", self.publish_firmware, methods=["POST"]
        )
        return router

    async def list_firmware(self, request: Request) -> Response:
        filters = await _query(FirmwareList, request)
        owner = await self._owner(request)
        result = await self._firmware.list_firmware_for_owner(
            owner,
            device_type=filters.device_type,
            status=filters.status,
            page=filters.page,
            limit=filters.limit,
        )
        return json_response(result)

    async def get_firmware(self, request: Request, firmware_id: str) -> Response:
        owner = await self._owner(request)
        if (
            row := await self._firmware.get_firmware_for_owner(owner, firmware_id)
        ) is None:
            raise _missing()
        return json_response(row)

    async def create_firmware(self, request: Request) -> Response:
        body = await _body(request, CreateFirmware)
        owner = await self._owner(request)
        row = await self._firmware.create_firmware_for_owner(
            owner, cast(FirmwareCreate, body.model_dump())
        )
        return json_response(row, 201)

    async def update_firmware(self, request: Request, firmware_id: str) -> Response:
        body = await _body(request, UpdateFirmware)
        owner = await self._owner(request)
        row = await self._firmware.update_firmware_for_owner(
            owner, firmware_id, body.model_dump(exclude_unset=True)
        )
        if row is None:
            raise _missing()
        return json_response(row)

    async def publish_firmware(self, request: Request, firmware_id: str) -> Response:
        owner = await self._owner(request)
        if (
            row := await self._firmware.publish_firmware_for_owner(owner, firmware_id)
        ) is None:
            raise _missing()
        return json_response(row)

    async def list_rollouts(self, request: Request) -> Response:
        filters = await _query(RolloutList, request)
        owner = await self._owner(request)
        result = await self._firmware.list_rollouts_for_owner(
            owner,
            firmware_id=filters.firmware_id,
            status=filters.status,
            page=filters.page,
            limit=filters.limit,
        )
        return json_response(result)

    async def create_rollout(self, request: Request) -> Response:
        body = await _body(request, CreateRollout)
        owner = await self._owner(request)
        try:
            result = await self._firmware.create_rollout_for_owner(
                owner,
                body.firmware_id,
                device_ids=body.device_ids,
                fleet_id=body.fleet_id,
                strategy=body.strategy,
            )
        except FirmwareRolloutError as error:
            if error.reason == "not_found":
                raise _missing() from None
            if error.reason == "not_published":
                raise FirmwareError(
                    400,
                    "firmware.notPublished",
                    "Firmware must be published before rollout.",
                ) from None
            raise FirmwareError(
                400,
                "firmware.rolloutTargetsRequired",
                "At least one owned device id or a fleet with members is required.",
            ) from None
        return json_response(result.row, 201)

    async def set_status(
        self, request: Request, rollout_id: str, device_id: str
    ) -> Response:
        headers = await resource_rate_limit(
            self._rate_limit, "firmware:device-status", request, None, no_store=True
        )
        identity = await self._authorize_device(request)
        if identity is None:
            raise FirmwareError(
                401, "devices.invalidToken", "Invalid device token.", headers=headers
            )
        try:
            body = await _body(request, DeviceReport)
        except ApiError as error:
            error.headers = {**headers, **(error.headers or {})}
            raise
        if identity.device_id != device_id:
            raise FirmwareError(
                403,
                "devices.tokenMismatch",
                "Token does not match device.",
                headers=headers,
            )
        if not await self._firmware.record_rollout_device_status(
            identity, rollout_id, body.status, body.error_message
        ):
            raise FirmwareError(
                404,
                "firmware.taskNotFound",
                "Firmware update task not found.",
                headers=headers,
            )
        response = json_response({"ok": True})
        response.headers.update(headers)
        return response
