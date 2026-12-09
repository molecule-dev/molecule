"""Owner-scoped versioned resource templates and snapshot substitution."""

import json
import re
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from functools import partial
from typing import Annotated, Any, NotRequired, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
)

from molecule_api.database import Database, Row, identifier
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
    resource_pagination,
)
from molecule_api.js_values import JS_SPACE_CLASS, js_string
from molecule_api.session import Sessions, resource_id
from molecule_api.validation import validate_utf16_limit

_TABLE = '"resource-templates"'
_JSON = frozenset({"snapshot", "variables", "tags"})
_VARIABLE = re.compile(
    rf"\{{\{{[{JS_SPACE_CLASS}]*([A-Za-z_][A-Za-z_0-9]*)[{JS_SPACE_CLASS}]*\}}\}}"
)

type Scalar = str | int | float | bool | None
type VariableValues = Mapping[str, Scalar]
Name = Annotated[
    str,
    StringConstraints(min_length=1, max_length=255),
    AfterValidator(partial(validate_utf16_limit, maximum=255)),
]
Slug = Annotated[
    str,
    StringConstraints(min_length=1, max_length=255, pattern=r"^[a-z0-9][a-z0-9_-]*$"),
]
Tag = Annotated[
    str,
    StringConstraints(min_length=1, max_length=64),
    AfterValidator(partial(validate_utf16_limit, maximum=64)),
]
Description = Annotated[
    str,
    StringConstraints(max_length=2048),
    AfterValidator(partial(validate_utf16_limit, maximum=2048)),
]
VariableDescription = Annotated[
    str,
    StringConstraints(max_length=512),
    AfterValidator(partial(validate_utf16_limit, maximum=512)),
]
VariableName = Annotated[
    str,
    StringConstraints(min_length=1, max_length=64, pattern=r"^[A-Za-z_][A-Za-z_0-9]*$"),
]


class TemplateVariable(TypedDict):
    name: str
    defaultValue: NotRequired[Scalar]
    required: NotRequired[bool]
    description: NotRequired[str]


class InstantiateResult(TypedDict):
    payload: object
    resolvedVariables: dict[str, Scalar]
    missingVariables: list[str]


class VariableInput(BaseModel):
    model_config = ConfigDict(strict=True)
    name: VariableName
    defaultValue: Scalar = None
    required: bool = False
    description: VariableDescription = ""


class CreateTemplateInput(BaseModel):
    model_config = ConfigDict(strict=True)
    resourceType: Name
    slug: Slug
    name: Name
    description: Description | None = None
    snapshot: Any
    variables: list[VariableInput] = Field(default_factory=list)
    tags: list[Tag] = Field(default_factory=list)
    isPublic: bool = False


class UpdateTemplateInput(BaseModel):
    model_config = ConfigDict(strict=True)
    name: Name | None = None
    description: Description | None = None
    snapshot: Any = None
    variables: list[VariableInput] = Field(default_factory=list)
    tags: list[Tag] = Field(default_factory=list)
    isPublic: bool = False

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("The template name must be a string")
        return value


class InstantiateInput(BaseModel):
    model_config = ConfigDict(strict=True)
    variables: dict[str, Scalar] = Field(default_factory=dict)


def substitute_string(
    value: str, variables: VariableValues, missing: list[str] | None = None
) -> str:
    unresolved = missing if missing is not None else []

    def replace(match: re.Match[str]) -> str:
        name = match[1]
        if name not in variables:
            if name not in unresolved:
                unresolved.append(name)
            return match[0]
        supplied = variables[name]
        return "" if supplied is None else js_string(supplied)

    return _VARIABLE.sub(replace, value)


def substitute(
    value: object, variables: VariableValues, missing: list[str] | None = None
) -> object:
    unresolved = missing if missing is not None else []
    if isinstance(value, str):
        return substitute_string(value, variables, unresolved)
    if isinstance(value, list):
        return [substitute(item, variables, unresolved) for item in value]
    if isinstance(value, dict):
        return {
            key: substitute(item, variables, unresolved) for key, item in value.items()
        }
    return value


def merge_variable_values(
    declared: Sequence[TemplateVariable], supplied: VariableValues
) -> dict[str, Scalar]:
    return {
        **{
            entry["name"]: entry["defaultValue"]
            for entry in declared
            if "defaultValue" in entry
        },
        **supplied,
    }


def instantiate_template(
    snapshot: object, declared: Sequence[TemplateVariable], supplied: VariableValues
) -> InstantiateResult:
    resolved = merge_variable_values(declared, supplied)
    missing: list[str] = []
    payload = substitute(snapshot, resolved, missing)
    for entry in declared:
        name = entry["name"]
        if entry.get("required") and resolved.get(name) is None and name not in missing:
            missing.append(name)
    return {
        "payload": payload,
        "resolvedVariables": resolved,
        "missingVariables": missing,
    }


def _not_found() -> ApiError:
    return ApiError(404, "template.error.notFound", "Template not found")


def can_view_template(template: Row, user_id: str | None) -> bool:
    return bool(template["isPublic"] or can_edit_template(template, user_id))


def can_edit_template(template: Row, user_id: str | None) -> bool:
    return bool(user_id and str(template["createdBy"]) == user_id)


class Templates:
    def __init__(self, database: Database) -> None:
        self.database = database
        self._sqlite = getattr(database, "provider", None) == "sqlite"

    def _row(self, row: Row) -> Row:
        if not self._sqlite:
            return row
        result = {**row, "isPublic": bool(row["isPublic"])}
        for field in _JSON:
            if isinstance(result[field], str):
                result[field] = json.loads(result[field])
        return result

    def _parameter(self, field: str, index: int, value: object) -> tuple[str, object]:
        placeholder = f"${index}"
        if field in _JSON:
            return (
                placeholder if self._sqlite else placeholder + "::text::jsonb",
                json.dumps(value, allow_nan=False),
            )
        return placeholder, value

    async def create(self, *, owner: str | None, fields: Mapping[str, object]) -> Row:
        data: dict[str, object] = {"id": str(uuid4()), **fields, "createdBy": owner}
        parameters = [
            self._parameter(field, i, value)
            for i, (field, value) in enumerate(data.items(), 1)
        ]
        columns = ", ".join(map(identifier, data))
        placeholders = ", ".join(placeholder for placeholder, _ in parameters)
        rows = await self.database.query(
            f"""INSERT INTO {_TABLE} ({columns}) VALUES ({placeholders})
            ON CONFLICT ("resourceType", "slug") DO NOTHING RETURNING *""",
            [value for _, value in parameters],
        )
        if not rows.rows:
            raise ApiError(
                409,
                "template.error.conflict",
                "Template with that slug already exists",
            )
        return self._row(rows.rows[0])

    async def get(self, template_id: str) -> Row | None:
        result = await self.database.query(
            f'SELECT * FROM {_TABLE} WHERE "id" = $1', [template_id]
        )
        return self._row(result.rows[0]) if result.rows else None

    async def get_by_slug(self, resource_type: str, slug: str) -> Row | None:
        result = await self.database.query(
            f'SELECT * FROM {_TABLE} WHERE "resourceType" = $1 AND "slug" = $2',
            [resource_type, slug],
        )
        return self._row(result.rows[0]) if result.rows else None

    async def instantiate_by_id(
        self, template_id: str, variables: VariableValues | None = None
    ) -> InstantiateResult | None:
        template = await self.get(template_id)
        if template is None:
            return None
        return instantiate_template(
            template["snapshot"], template["variables"], variables or {}
        )

    async def update(
        self, template_id: str, owner: str, fields: Mapping[str, object]
    ) -> Row | None:
        if not fields:
            existing = await self.get(template_id)
            return existing if existing and can_edit_template(existing, owner) else None
        data: dict[str, object] = {**fields, "updatedAt": datetime.now(UTC)}
        parameters = [
            self._parameter(field, i, value)
            for i, (field, value) in enumerate(data.items(), 3)
        ]
        assignments = ", ".join(
            f"{identifier(field)} = {placeholder}"
            for field, (placeholder, _) in zip(data, parameters, strict=True)
        )
        rows = await self.database.query(
            f"""UPDATE {_TABLE} SET {assignments}, "version" = "version" + 1
            WHERE "id" = $1 AND "createdBy" = $2 RETURNING *""",
            [template_id, owner, *(value for _, value in parameters)],
        )
        return self._row(rows.rows[0]) if rows.rows else None

    async def delete(self, template_id: str, owner: str) -> bool:
        result = await self.database.query(
            f'DELETE FROM {_TABLE} WHERE "id" = $1 AND "createdBy" = $2 RETURNING "id"',
            [template_id, owner],
        )
        return bool(result.rows)

    async def list_templates(
        self,
        *,
        viewer: str | None = None,
        resource_type: str | None = None,
        creator: str | None = None,
        public_only: bool = False,
        tags: Sequence[str] = (),
        limit: int = 50,
        offset: int = 0,
    ) -> Row:
        values: list[object] = []
        if not public_only and viewer is not None:
            values.append(viewer)
            clauses = ['("isPublic" = TRUE OR "createdBy" = $1)']
        else:
            clauses = ['"isPublic" = TRUE']
        for name, value in (("resourceType", resource_type), ("createdBy", creator)):
            if value is not None:
                values.append(value)
                clauses.append(f"{identifier(name)} = ${len(values)}")
        if tags:
            marks = ", ".join(
                f"${i}" for i in range(len(values) + 1, len(values) + len(tags) + 1)
            )
            values.extend(tags)
            tag_rows = (
                'json_each("tags") AS tag'
                if self._sqlite
                else 'jsonb_array_elements_text("tags") AS tag(value)'
            )
            clauses.append(
                f"EXISTS (SELECT 1 FROM {tag_rows} WHERE tag.value IN ({marks}))"
            )
        where = " AND ".join(clauses)
        limit, offset = min(500, max(1, limit)), max(0, offset)
        result = await self.database.query(
            f'''WITH matching AS (SELECT * FROM {_TABLE} WHERE {where}),
                count AS (SELECT COUNT(*) AS total FROM matching),
                page AS (SELECT * FROM matching ORDER BY "createdAt" DESC, "id"
                    LIMIT ${len(values) + 1} OFFSET ${len(values) + 2})
            SELECT count.total, page.* FROM count LEFT JOIN page ON TRUE
            ORDER BY page."createdAt" DESC, page."id"''',
            [*values, limit, offset],
        )
        total = result.rows[0]["total"]
        data = []
        for row in result.rows:
            if row["id"] is not None:
                row.pop("total")
                data.append(self._row(row))
        return {"data": data, "total": total, "limit": limit, "offset": offset}


class TemplateRoutes:
    def __init__(self, templates: Templates, sessions: Sessions) -> None:
        self.templates, self.sessions = templates, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/resource-templates")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{id}", self.read, methods=["GET"])
        router.add_api_route("/{id}", self.update, methods=["PATCH"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"], status_code=204)
        router.add_api_route("/{id}/instantiate", self.instantiate, methods=["POST"])
        return router

    async def _get(self, identifier_: str) -> Row:
        normalized = resource_id(identifier_)
        template = (
            await self.templates.get(normalized) if normalized is not None else None
        )
        if template is None:
            raise _not_found()
        return template

    async def create(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            CreateTemplateInput,
            validation_key="template.error.validationFailed",
            message="Invalid template.",
            report_fields=True,
        )
        with resource_operation(
            "template.error.createFailed", "Failed to create template"
        ):
            created = await self.templates.create(
                owner=session.user_id,
                fields=data.model_dump(exclude_unset=True)
                | {
                    "variables": [
                        item.model_dump(exclude_unset=True) for item in data.variables
                    ],
                    "tags": data.tags,
                },
            )
        return json_response(created, 201)

    async def list(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        query = request.query_params
        supplied_tags = query.getlist("tags")
        tags = (
            supplied_tags
            if len(supplied_tags) > 1
            else [
                part.strip()
                for value in supplied_tags
                for part in value.split(",")
                if part.strip()
            ]
        )
        creator_query = query.get("createdBy") or None
        creator = resource_id(creator_query) if creator_query else None
        page = resource_pagination(request, default_limit=50)
        if creator_query is not None and creator is None:
            return json_response({"data": [], "total": 0, **page})
        with resource_operation(
            "template.error.listFailed", "Failed to list templates"
        ):
            rows = await self.templates.list_templates(
                viewer=session.user_id,
                resource_type=query.get("resourceType") or None,
                creator=creator,
                public_only=query.get("publicOnly") in ("true", "1"),
                tags=tags,
                **page,
            )
        return json_response(rows)

    async def read(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        with resource_operation("template.error.readFailed", "Failed to read template"):
            template = await self._get(id)
            if not can_view_template(template, session.user_id):
                raise _not_found()
            return json_response(template)

    async def update(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        patch = await parse_resource_input(
            request,
            UpdateTemplateInput,
            validation_key="template.error.validationFailed",
            message="Invalid template update.",
            report_fields=True,
        )
        with resource_operation(
            "template.error.updateFailed", "Failed to update template"
        ):
            template = await self._get(id)
            if not can_edit_template(template, session.user_id):
                raise ApiError(
                    403,
                    "template.error.forbidden",
                    "You do not have permission to modify this template",
                )
            updated = await self.templates.update(
                str(template["id"]),
                session.user_id,
                patch.model_dump(exclude_unset=True),
            )
            if updated is None:
                raise _not_found()
            return json_response(updated)

    async def delete(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        with resource_operation(
            "template.error.deleteFailed", "Failed to delete template"
        ):
            template = await self._get(id)
            if not can_edit_template(template, session.user_id):
                raise ApiError(
                    403,
                    "template.error.forbidden",
                    "You do not have permission to modify this template",
                )
            if not await self.templates.delete(str(template["id"]), session.user_id):
                raise _not_found()
            return Response(status_code=204)

    async def instantiate(self, id: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        data = await parse_resource_input(
            request,
            InstantiateInput,
            validation_key="template.error.validationFailed",
            message="Invalid template variables.",
            report_fields=True,
            empty_as_object=True,
        )
        with resource_operation(
            "template.error.instantiateFailed", "Failed to instantiate template"
        ):
            template = await self._get(id)
            if not can_view_template(template, session.user_id):
                raise _not_found()
            return json_response(
                instantiate_template(
                    template["snapshot"], template["variables"], data.variables
                )
            )
