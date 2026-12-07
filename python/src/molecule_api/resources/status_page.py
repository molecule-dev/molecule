"""Public service status and permission-gated incident management."""

import logging
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Annotated, Literal, Self, TypedDict
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    model_validator,
)
from starlette.background import BackgroundTask

from molecule_api.analytics import Analytics
from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.permissions import Permissions
from molecule_api.resources.access import can_manage
from molecule_api.session import Sessions, resource_id

logger = logging.getLogger(__name__)
_VALIDATION_KEY = "status.error.validationFailed"
type Severity = Literal["minor", "major", "critical"]
type IncidentStatus = Literal["investigating", "identified", "monitoring", "resolved"]


def _validate_url(url: str) -> str:
    parts = urlsplit(url)
    if (
        parts.scheme not in ("https", "http")
        or not parts.hostname
        or parts.username is not None
    ):
        raise ValueError("A monitored service must have an HTTP or HTTPS URL")
    return url


MonitorUrl = Annotated[str, AfterValidator(_validate_url)]
ServiceName = Annotated[str, Field(max_length=255)]
IncidentTitle = Annotated[str, Field(max_length=500)]
Int32 = Annotated[int, Field(ge=-(2**31), le=2**31 - 1)]


class ServiceOptions(BaseModel):
    model_config = ConfigDict(strict=True)
    method: Literal["GET", "HEAD", "POST"] = "GET"
    expectedStatus: Int32 = 200
    timeoutMs: Int32 = 10_000
    intervalMs: Int32 = 60_000
    groupName: ServiceName | None = None
    enabled: bool = True


class ServiceInput(ServiceOptions):
    name: ServiceName
    url: MonitorUrl


class ServicePatch(ServiceOptions):
    name: ServiceName | None = None
    url: MonitorUrl | None = None

    @model_validator(mode="after")
    def check_explicit_values(self) -> Self:
        if any(
            key in self.model_fields_set and getattr(self, key) is None
            for key in ("name", "url", "groupName")
        ):
            raise ValueError("Use strings for service name, URL, and group name")
        return self


class IncidentInput(BaseModel):
    model_config = ConfigDict(strict=True)
    serviceId: str
    title: IncidentTitle
    description: str | None = None
    severity: Severity
    status: IncidentStatus
    autoDetected: bool = False
    startedAt: AwareDatetime


class IncidentPatch(BaseModel):
    model_config = ConfigDict(strict=True)
    title: IncidentTitle | None = None
    description: str | None = None
    severity: Severity | None = None
    status: IncidentStatus | None = None
    resolvedAt: AwareDatetime | None = None

    @model_validator(mode="after")
    def check_required_fields(self) -> Self:
        if any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError("Incident fields must contain values when supplied")
        return self


class IncidentFilters(TypedDict, total=False):
    status: str


def _service_row(row: Row) -> Row:
    return {**row, "enabled": bool(row["enabled"])}


def _incident_row(row: Row) -> Row:
    return {**row, "autoDetected": bool(row["autoDetected"])}


def _not_found(resource: Literal["incident", "service"]) -> ApiError:
    return ApiError(
        404, f"status.error.{resource}NotFound", f"{resource.capitalize()} not found"
    )


class StatusPage:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def list_services(self, *, enabled_only: bool = False) -> list[Row]:
        result = await self.store.database.query(
            '''SELECT service.*, latest."id" AS "latestId", latest."status" AS "latestStatus",
                      latest."httpStatus" AS "latestHttpStatus", latest."latencyMs" AS "latestLatency",
                      latest."error" AS "latestError", latest."checkedAt" AS "latestCheckedAt"
               FROM "services" service LEFT JOIN "checks" latest ON latest."id" = (
                   SELECT "id" FROM "checks" WHERE "serviceId" = service."id"
                   ORDER BY "checkedAt" DESC, "id" LIMIT 1
               )
               WHERE NOT $1 OR service."enabled" = TRUE
               ORDER BY service."name", service."id"''',
            [enabled_only],
        )
        services = []
        for row in result.rows:
            latest_id = row.pop("latestId")
            latest = {
                "id": latest_id,
                "serviceId": row["id"],
                "status": row.pop("latestStatus"),
                "httpStatus": row.pop("latestHttpStatus"),
                "latencyMs": row.pop("latestLatency"),
                "error": row.pop("latestError"),
                "checkedAt": row.pop("latestCheckedAt"),
            }
            services.append(
                {**_service_row(row), "latestCheck": latest if latest_id else None}
            )
        return services

    async def summary(self) -> Row:
        statuses = []
        for service in await self.list_services(enabled_only=True):
            check = service["latestCheck"] or {}
            statuses.append(
                {
                    "id": service["id"],
                    "name": service["name"],
                    "status": check.get("status", "unknown"),
                    "latencyMs": check.get("latencyMs"),
                }
            )
        recent = {entry["status"] for entry in statuses}
        overall = (
            "down"
            if "down" in recent
            else "degraded"
            if "degraded" in recent
            else "operational"
        )
        return {"status": overall, "services": statuses, "checkedAt": datetime.now(UTC)}

    async def detail(self, service_id: str) -> Row | None:
        service = await self.store.find_one("services", id=service_id)
        if service is None:
            return None
        checks = await self.store.find_many(
            "checks",
            serviceId=service_id,
            order_by=(("checkedAt", True), "id"),
            limit=50,
        )
        return {**_service_row(service), "recentChecks": checks}

    async def create_service(self, data: Mapping[str, object]) -> Row:
        return _service_row(
            await self.store.create("services", {**data, "id": str(uuid4())})
        )

    async def update_service(
        self, service_id: str, data: Mapping[str, object]
    ) -> Row | None:
        row = await self.store.update(
            "services", {**data, "updatedAt": datetime.now(UTC)}, id=service_id
        )
        return _service_row(row) if row else None

    async def delete_service(self, service_id: str) -> bool:
        return bool(await self.store.delete("services", id=service_id))

    async def list_incidents(
        self, status: str | None, *, limit: int, offset: int
    ) -> list[Row]:
        filters: IncidentFilters = {"status": status} if status else {}
        rows = await self.store.find_many(
            "incidents",
            order_by=(("startedAt", True), "id"),
            limit=limit,
            offset=offset,
            **filters,
        )
        return [_incident_row(row) for row in rows]

    async def create_incident(self, service_id: str, data: Mapping[str, object]) -> Row:
        async with self.store.transaction():
            if await self.store.find_one_for_update("services", id=service_id) is None:
                raise _not_found("service")
            row = await self.store.create(
                "incidents", {**data, "id": str(uuid4()), "serviceId": service_id}
            )
            return _incident_row(row)

    async def update_incident(
        self, incident_id: str, data: Mapping[str, object]
    ) -> Row | None:
        row = await self.store.update(
            "incidents", {**data, "updatedAt": datetime.now(UTC)}, id=incident_id
        )
        return _incident_row(row) if row else None

    async def uptime(self, service_id: str | None) -> list[Row]:
        if service_id:
            return await self.store.find_many(
                "uptimeWindows",
                serviceId=service_id,
                order_by=("serviceId", "window"),
                limit=None,
            )
        return await self.store.find_many(
            "uptimeWindows", order_by=("serviceId", "window"), limit=None
        )


class StatusPageRoutes:
    def __init__(
        self,
        status: StatusPage,
        sessions: Sessions,
        permissions: Permissions,
        analytics: Analytics,
    ) -> None:
        self.status, self.sessions, self.permissions, self.analytics = (
            status,
            sessions,
            permissions,
            analytics,
        )

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/status")
        router.add_api_route("", self.summary, methods=["GET"])
        router.add_api_route("/services", self.services, methods=["GET"])
        router.add_api_route("/services/{id}", self.detail, methods=["GET"])
        router.add_api_route("/incidents", self.incidents, methods=["GET"])
        router.add_api_route("/uptime", self.uptime, methods=["GET"])
        router.add_api_route(
            "/services", self.create_service, methods=["POST"], status_code=201
        )
        router.add_api_route("/services/{id}", self.update_service, methods=["PATCH"])
        router.add_api_route("/services/{id}", self.delete_service, methods=["DELETE"])
        router.add_api_route(
            "/incidents", self.create_incident, methods=["POST"], status_code=201
        )
        router.add_api_route("/incidents/{id}", self.update_incident, methods=["PATCH"])
        return router

    async def _admin(self, request: Request) -> None:
        session = await self.sessions.authenticate(request)
        if not await can_manage(session, self.permissions, "status"):
            raise ApiError(
                403,
                "status.error.forbidden",
                "Permission required to manage the status page",
            )

    async def _track(self, name: str, properties: Mapping[str, object]) -> None:
        try:
            await self.analytics.track({"name": name, "properties": properties})
        except Exception:  # noqa: BLE001 - analytics delivery does not affect status management
            logger.debug("Failed to track status page mutation")

    def _changed(
        self, row: Row, code: int, action: str, properties: Mapping[str, object]
    ) -> Response:
        response = json_response({"props": row}, code)
        if self.analytics.has_provider():
            response.background = BackgroundTask(self._track, action, properties)
        return response

    async def summary(self) -> Response:
        return json_response(await self.status.summary())

    async def services(self) -> Response:
        return json_response(await self.status.list_services())

    async def detail(self, id: str) -> Response:
        identifier = resource_id(id)
        row = await self.status.detail(identifier) if identifier else None
        if not row:
            raise _not_found("service")
        return json_response({"props": row})

    async def incidents(self, request: Request) -> Response:
        return json_response(
            await self.status.list_incidents(
                request.query_params.get("status"),
                **resource_pagination(request, default_limit=50, max_limit=1000),
            )
        )

    async def uptime(self, request: Request) -> Response:
        value = request.query_params.get("serviceId")
        selected = resource_id(value) if value else None
        return json_response(
            [] if value and not selected else await self.status.uptime(selected)
        )

    async def create_service(self, request: Request) -> Response:
        await self._admin(request)
        body = await parse_resource_input(
            request,
            ServiceInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid service",
        )
        row = await self.status.create_service(body.model_dump())
        return self._changed(row, 201, "service.created", {"serviceId": row["id"]})

    async def update_service(self, id: str, request: Request) -> Response:
        await self._admin(request)
        identifier = resource_id(id)
        if not identifier:
            raise _not_found("service")
        body = await parse_resource_input(
            request,
            ServicePatch,
            validation_key=_VALIDATION_KEY,
            message="Invalid service",
        )
        row = await self.status.update_service(
            identifier, body.model_dump(exclude_unset=True)
        )
        if not row:
            raise _not_found("service")
        return self._changed(row, 200, "service.updated", {"serviceId": identifier})

    async def delete_service(self, id: str, request: Request) -> Response:
        await self._admin(request)
        identifier = resource_id(id)
        if not identifier or not await self.status.delete_service(identifier):
            raise _not_found("service")
        return self._changed(
            {"id": identifier}, 200, "service.deleted", {"serviceId": identifier}
        )

    async def create_incident(self, request: Request) -> Response:
        await self._admin(request)
        body = await parse_resource_input(
            request,
            IncidentInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid incident",
        )
        service_id = resource_id(body.serviceId)
        if not service_id:
            raise ApiError(400, _VALIDATION_KEY, "Invalid service ID")
        row = await self.status.create_incident(
            service_id, body.model_dump(exclude={"serviceId"})
        )
        return self._changed(
            row,
            201,
            "incident.created",
            {"incidentId": row["id"], "serviceId": service_id},
        )

    async def update_incident(self, id: str, request: Request) -> Response:
        await self._admin(request)
        identifier = resource_id(id)
        if not identifier:
            raise _not_found("incident")
        body = await parse_resource_input(
            request,
            IncidentPatch,
            validation_key=_VALIDATION_KEY,
            message="Invalid incident",
        )
        patch = body.model_dump(exclude_unset=True)
        row = await self.status.update_incident(identifier, patch)
        if not row:
            raise _not_found("incident")
        properties = {"incidentId": identifier}
        if "status" in patch:
            properties["status"] = patch["status"]
        return self._changed(row, 200, "incident.updated", properties)
