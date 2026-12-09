"""Owner-scoped projects with unique slugs and atomic partial JSON updates."""

import json
import logging
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, JsonValue, StringConstraints, ValidationError
from starlette.background import BackgroundTask

from molecule_api.analytics import Analytics, AnalyticsEvent
from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.session import Sessions, resource_id
from molecule_api.slug import unique_slug_in_table

_LOGGER = logging.getLogger(__name__)
_TABLE = "projects"
_JSON = ("packages", "settings", "envVars", "brandingSpec")
ProjectType = Literal[
    "api", "app", "full-stack", "static", "status-page", "status-page-edge"
]
SandboxStatus = Literal["creating", "queued", "running", "sleeping", "stopped"]
ProjectName = Annotated[str, StringConstraints(min_length=1)]


class ProjectCreate(BaseModel):
    name: ProjectName
    projectType: ProjectType
    framework: str | None = None
    packages: list[str] | None = None
    template: str | None = None
    productionRegion: str | None = None


class ProjectUpdate(BaseModel):
    name: ProjectName | None = None
    settings: dict[str, JsonValue] | None = None
    envVars: dict[str, str] | None = None
    sandboxId: str | None = None
    sandboxStatus: SandboxStatus | None = None
    framework: str | None = None
    packages: list[str] | None = None
    projectType: ProjectType | None = None
    templateSlug: str | None = None
    brandingSpec: dict[str, JsonValue] | None = None


def _decoded(value: object) -> object:
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def _bag(value: object) -> dict:
    decoded = _decoded(value)
    return decoded if isinstance(decoded, dict) else {}


def _wire(row: Row) -> Row:
    visible = {**row, **{name: _decoded(row[name]) for name in _JSON}}
    if visible.get("productionRegion") is None:
        visible.pop("productionRegion", None)
    return visible


class Projects:
    """Keep resource authorization in every database query."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def create(self, owner_id: str, body: ProjectCreate) -> Row:
        async with self.store.transaction():
            await self.store.lock_key("molecule-projects:slug")
            slug = await unique_slug_in_table(
                self.store,
                _TABLE,
                "slug",
                body.name,
                max_length=255,
                fallback="project",
            )
            row = await self.store.create(
                _TABLE,
                {
                    "userId": owner_id,
                    "name": body.name,
                    "slug": slug,
                    "projectType": body.projectType,
                    "framework": body.framework,
                    "packages": body.packages or [],
                    "envVars": {},
                    "settings": {},
                    **body.model_dump(include={"productionRegion"}, exclude_unset=True),
                },
            )
        return _wire(row)

    async def list_projects(self, owner_id: str) -> list[Row]:
        rows = await self.store.find_many(
            _TABLE,
            order_by="updatedAt",
            descending=True,
            limit=None,
            userId=owner_id,
        )
        return [_wire(row) for row in rows]

    async def get(self, owner_id: str, project_id: str) -> Row | None:
        row = await self.store.find_one(_TABLE, id=project_id, userId=owner_id)
        return _wire(row) if row is not None else None

    async def update(
        self, owner_id: str, project_id: str, body: ProjectUpdate
    ) -> Row | None:
        async with self.store.transaction():
            project = await self.store.find_one_for_update(
                _TABLE, id=project_id, userId=owner_id
            )
            if project is None:
                return None
            patch = body.model_dump(exclude_unset=True)
            for name in ("settings", "envVars"):
                if name in patch:
                    patch[name] = {**_bag(project[name]), **(patch[name] or {})}
            for name in ("name", "projectType", "packages", "sandboxStatus"):
                if name in patch and patch[name] is None:
                    raise ApiError(
                        400,
                        "project.error.invalidUpdate",
                        f"{name} must contain a value",
                    )
            patch["updatedAt"] = datetime.now(UTC)
            updated = await self.store.update(
                _TABLE, patch, id=project_id, userId=owner_id
            )
            return _wire(updated) if updated is not None else None

    async def delete(self, owner_id: str, project_id: str) -> bool:
        return bool(await self.store.delete(_TABLE, id=project_id, userId=owner_id))


class ProjectRoutes:
    """Expose the upstream project's private create, list, and object routes."""

    def __init__(
        self, projects: Projects, sessions: Sessions, analytics: Analytics | None = None
    ) -> None:
        self.projects = projects
        self.sessions = sessions
        self.analytics = analytics

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/projects")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{project_id}", self.read, methods=["GET"])
        router.add_api_route("/{project_id}", self.update, methods=["PATCH"])
        router.add_api_route(
            "/{project_id}", self.delete, methods=["DELETE"], status_code=204
        )
        return router

    async def _owner(self, request: Request) -> str:
        try:
            return (await self.sessions.authenticate(request)).user_id
        except ApiError as error:
            if error.status == 401:
                raise ApiError(
                    401,
                    "user.error.unauthorized",
                    "Unauthorized",
                    headers=error.headers,
                ) from None
            raise

    @staticmethod
    def _forbidden() -> ApiError:
        return ApiError(403, "project.error.forbidden", "Access denied")

    async def _project(self, request: Request, project_id: str) -> tuple[str, str, Row]:
        owner = await self._owner(request)
        normalized = resource_id(project_id)
        if normalized is not None:
            try:
                project = await self.projects.get(owner, normalized)
                if project is not None:
                    return owner, normalized, project
            except Exception:  # noqa: BLE001 - authorization fails closed on storage errors
                _LOGGER.warning("Project access lookup failed")
        raise self._forbidden()

    async def _track(self, event: AnalyticsEvent) -> None:
        if self.analytics is None or not self.analytics.has_provider():
            return
        try:
            await self.analytics.track(event)
        except Exception:  # noqa: BLE001 - telemetry must not affect project writes
            _LOGGER.debug("Project analytics delivery failed")

    async def create(self, request: Request) -> Response:
        owner = await self._owner(request)
        try:
            body = ProjectCreate.model_validate_json(await request.body())
        except ValidationError as error:
            issues = error.errors(
                include_url=False, include_context=False, include_input=False
            )
            if any(
                issue["loc"] == ("name",)
                or (issue["loc"] == ("projectType",) and issue["type"] == "missing")
                for issue in issues
            ):
                raise ApiError(
                    400,
                    "project.error.nameAndTypeRequired",
                    "Project name and type are required",
                ) from None
            if any(issue["loc"] == ("projectType",) for issue in issues):
                raise ApiError(
                    400,
                    "project.error.invalidType",
                    "Unsupported projectType; expected one of: api, app, full-stack, static, status-page, status-page-edge",
                ) from None
            raise ApiError(
                400, "project.error.invalidInput", "Invalid project"
            ) from None
        with resource_operation(
            "project.error.createFailed", "Failed to create project"
        ):
            project = await self.projects.create(owner, body)
        response = json_response(project, 201)
        response.background = BackgroundTask(
            self._track,
            {
                "name": "project.created",
                "userId": owner,
                "properties": {
                    "projectType": body.projectType,
                    "framework": body.framework,
                    "template": body.template,
                    "packages": ",".join((body.packages or [])[:10]),
                },
            },
        )
        return response

    async def list(self, request: Request) -> Response:
        owner = await self._owner(request)
        with resource_operation("project.error.listFailed", "Failed to list projects"):
            projects = await self.projects.list_projects(owner)
        return json_response(projects)

    async def read(self, request: Request, project_id: str) -> Response:
        _, _, project = await self._project(request, project_id)
        return json_response(project)

    async def update(self, request: Request, project_id: str) -> Response:
        owner, normalized, _ = await self._project(request, project_id)
        body = await parse_resource_input(
            request,
            ProjectUpdate,
            validation_key="project.error.invalidInput",
            message="Invalid project update",
        )
        with resource_operation(
            "project.error.updateFailed", "Failed to update project"
        ):
            project = await self.projects.update(owner, normalized, body)
        if project is None:
            raise self._forbidden()
        return json_response(project)

    async def delete(self, request: Request, project_id: str) -> Response:
        owner, normalized, _ = await self._project(request, project_id)
        with resource_operation(
            "project.error.deleteFailed", "Failed to delete project"
        ):
            deleted = await self.projects.delete(owner, normalized)
        if not deleted:
            raise self._forbidden()
        return Response(
            status_code=204,
            background=BackgroundTask(
                self._track,
                {
                    "name": "project.deleted",
                    "userId": owner,
                    "properties": {"projectId": normalized},
                },
            ),
        )
