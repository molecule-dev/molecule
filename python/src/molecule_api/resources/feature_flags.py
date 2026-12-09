"""User-owned feature flags and their prioritized targeting rules."""

import json
from datetime import UTC, datetime
from functools import cache, partial
from typing import Annotated, Literal, cast
from uuid import UUID

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    Field,
    JsonValue,
    StringConstraints,
    ValidationInfo,
    field_validator,
)
from pydantic_core import PydanticCustomError

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row
from molecule_api.http import json_response
from molecule_api.i18n import I18nProvider
from molecule_api.request_validation import (
    UuidString,
    coerce_numeric_query,
    validate_body,
    validate_query,
)
from molecule_api.session import Sessions
from molecule_api.validation import validate_utf16_limit

_FLAGS = "feature_flags"
_RULES = "feature_flag_targeting_rules"
_JSON_FIELDS = {"default_value", "value", "serve_value"}
FlagType = Literal["boolean", "multivariate", "string", "number"]
FlagState = Literal["on", "off", "killed", "scheduled"]
Name = Annotated[
    str,
    StringConstraints(min_length=1, max_length=255),
    AfterValidator(partial(validate_utf16_limit, maximum=255)),
]
Environment = Annotated[
    str,
    StringConstraints(min_length=1, max_length=64),
    AfterValidator(partial(validate_utf16_limit, maximum=64)),
]
Description = Annotated[
    str,
    StringConstraints(max_length=2000),
    AfterValidator(partial(validate_utf16_limit, maximum=2000)),
]


def _number(value: object) -> object:
    if type(value) not in (int, float):
        raise PydanticCustomError("invalid_type", "A JSON number is required")
    return value


JsonInteger = Annotated[int, BeforeValidator(_number)]


class _Input(BaseModel):
    @field_validator("*", mode="before")
    @classmethod
    def reject_nulls(cls, value: object, info: ValidationInfo) -> object:
        if value is None and info.field_name not in _JSON_FIELDS:
            raise PydanticCustomError(
                "invalid_type", "An explicitly supplied field must contain a value"
            )
        return value


class FlagUpdate(_Input):
    name: Name | None = None
    description: Description | None = None
    default_value: JsonValue = None
    rollout_percentage: Annotated[JsonInteger, Field(ge=0, le=100)] | None = None
    is_enabled: Annotated[bool, Field(strict=True)] | None = None
    state: FlagState | None = None
    environment: Environment | None = None
    stale_days: Annotated[JsonInteger, Field(ge=0, le=2**53 - 1)] | None = None


class FlagCreate(_Input):
    project_id: UuidString | None = None
    key: Annotated[
        str,
        StringConstraints(min_length=1, max_length=120, pattern=r"^[a-zA-Z0-9_.-]+$"),
    ]
    name: Name
    description: Description | None = None
    flag_type: FlagType = "boolean"
    default_value: JsonValue = False
    rollout_percentage: Annotated[JsonInteger, Field(ge=0, le=100)] = 0
    is_enabled: Annotated[bool, Field(strict=True)] = False
    environment: Environment = "production"
    stale_days: Annotated[JsonInteger, Field(ge=0, le=2**53 - 1)] = 30


class FlagList(BaseModel):
    page: Annotated[
        int, Field(ge=1, le=2**53 - 1), BeforeValidator(coerce_numeric_query)
    ] = 1
    limit: Annotated[
        int, Field(ge=1, le=200), BeforeValidator(coerce_numeric_query)
    ] = 50
    project_id: UuidString | None = None
    environment: Environment | None = None
    state: FlagState | None = None


class RuleInput(_Input):
    attribute: Annotated[
        str,
        StringConstraints(min_length=1, max_length=120),
        AfterValidator(partial(validate_utf16_limit, maximum=120)),
    ]
    operator: Annotated[
        str,
        StringConstraints(min_length=1, max_length=40),
        AfterValidator(partial(validate_utf16_limit, maximum=40)),
    ]
    value: JsonValue = None
    serve_value: JsonValue = None
    priority: Annotated[JsonInteger, Field(ge=0, le=10_000)] = 100
    description: Description | None = None


_validate_list = validate_query(FlagList)
_validate_body = cache(validate_body)


class UserFeatureFlags:
    """Keep resource reads and writes scoped by authenticated owner."""

    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _encode(self, values: Row) -> Row:
        if not self._sqlite:
            return values
        return {
            key: json.dumps(value, separators=(",", ":"), ensure_ascii=False)
            if key in _JSON_FIELDS and value is not None
            else value
            for key, value in values.items()
        }

    def _decode(self, row: Row) -> Row:
        if not self._sqlite:
            return row
        decoded = row.copy()
        for key in _JSON_FIELDS & row.keys():
            if isinstance(row[key], str):
                decoded[key] = json.loads(row[key])
        if "is_enabled" in row:
            decoded["is_enabled"] = bool(row["is_enabled"])
        return decoded

    async def list_flags(self, user_id: str, query: FlagList) -> Row:
        filters = query.model_dump(
            mode="json", exclude={"page", "limit"}, exclude_none=True
        )
        if query.project_id is not None:
            filters["project_id"] = query.project_id.lower()
        filters["user_id"] = user_id
        rows = await self.store.find_many(
            _FLAGS,
            order_by=("updated_at", "created_at"),
            descending=True,
            limit=query.limit,
            offset=(query.page - 1) * query.limit,
            **filters,
        )
        return {
            "data": [self._decode(row) for row in rows],
            "total": await self.store.count(_FLAGS, **filters),
            "page": query.page,
            "limit": query.limit,
        }

    async def get_flag(self, user_id: str, flag_id: str) -> Row | None:
        row = await self.store.find_one(_FLAGS, id=flag_id, user_id=user_id)
        return self._decode(row) if row is not None else None

    async def create_flag(self, user_id: str, body: FlagCreate) -> Row:
        values = body.model_dump(mode="json")
        if body.project_id is not None:
            values["project_id"] = body.project_id.lower()
        if values["default_value"] is None:
            values["default_value"] = False
        row = await self.store.create(
            _FLAGS, self._encode({**values, "user_id": user_id})
        )
        return self._decode(row)

    async def update_flag(
        self, user_id: str, flag_id: str, body: FlagUpdate
    ) -> Row | None:
        values = self._encode(body.model_dump(mode="json", exclude_unset=True))
        if values:
            values["updated_at"] = datetime.now(UTC)
        row = await self.store.update(_FLAGS, values, id=flag_id, user_id=user_id)
        return self._decode(row) if row is not None else None

    async def delete_flag(self, user_id: str, flag_id: str) -> bool:
        return bool(await self.store.delete(_FLAGS, id=flag_id, user_id=user_id))

    async def list_rules(self, user_id: str, flag_id: str) -> list[Row] | None:
        if not await self.store.find_one(_FLAGS, id=flag_id, user_id=user_id):
            return None
        rows = await self.store.find_many(
            _RULES, order_by="priority", limit=None, flag_id=flag_id
        )
        return [self._decode(row) for row in rows]

    async def add_rule(self, user_id: str, flag_id: str, body: RuleInput) -> Row | None:
        async with self.store.transaction():
            if not await self.store.find_one_for_update(
                _FLAGS, id=flag_id, user_id=user_id
            ):
                return None
            return self._decode(
                await self.store.create(
                    _RULES,
                    self._encode({**body.model_dump(mode="json"), "flag_id": flag_id}),
                )
            )

    async def delete_rule(self, user_id: str, flag_id: str, rule_id: str) -> bool:
        async with self.store.transaction():
            if not await self.store.find_one_for_update(
                _FLAGS, id=flag_id, user_id=user_id
            ):
                return False
            return bool(await self.store.delete(_RULES, id=rule_id, flag_id=flag_id))


def _not_found(request: Request, *, rule: bool = False) -> Response:
    key, message = (
        ("rule.notFound", "Rule not found")
        if rule
        else ("flag.notFound", "Flag not found")
    )
    registry = getattr(request.app.state, "bonds", None)
    translator = registry.get("i18n") if isinstance(registry, BondRegistry) else None
    if isinstance(translator, I18nProvider):
        message = translator.translate(key, default=message)
    return json_response({"error": message}, 404)


class FeatureFlagRoutes:
    """Expose the upstream feature flag and targeting rule routes."""

    def __init__(self, flags: UserFeatureFlags, sessions: Sessions) -> None:
        self.flags = flags
        self.sessions = sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/flags")
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/{flag_id}", self.read, methods=["GET"])
        router.add_api_route("/{flag_id}", self.update, methods=["PUT"])
        router.add_api_route(
            "/{flag_id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route("/{flag_id}/rules", self.rules, methods=["GET"])
        router.add_api_route(
            "/{flag_id}/rules", self.add_rule, methods=["POST"], status_code=201
        )
        router.add_api_route(
            "/{flag_id}/rules/{rule_id}",
            self.delete_rule,
            methods=["DELETE"],
            status_code=204,
        )
        return router

    async def _owner(self, request: Request) -> str:
        return (await self.sessions.authenticate(request)).user_id

    async def list(self, request: Request) -> Response:
        owner = await self._owner(request)
        query = cast(FlagList, (await _validate_list(request)).query)
        return json_response(await self.flags.list_flags(owner, query))

    async def create(self, request: Request) -> Response:
        owner = await self._owner(request)
        body = cast(FlagCreate, (await _validate_body(FlagCreate)(request)).body)
        return json_response(await self.flags.create_flag(owner, body), 201)

    async def read(self, request: Request, flag_id: UUID) -> Response:
        flag = await self.flags.get_flag(await self._owner(request), str(flag_id))
        return json_response(flag) if flag is not None else _not_found(request)

    async def update(self, request: Request, flag_id: UUID) -> Response:
        owner = await self._owner(request)
        body = cast(FlagUpdate, (await _validate_body(FlagUpdate)(request)).body)
        flag = await self.flags.update_flag(owner, str(flag_id), body)
        return json_response(flag) if flag is not None else _not_found(request)

    async def delete(self, request: Request, flag_id: UUID) -> Response:
        deleted = await self.flags.delete_flag(await self._owner(request), str(flag_id))
        return Response(status_code=204) if deleted else _not_found(request)

    async def rules(self, request: Request, flag_id: UUID) -> Response:
        rules = await self.flags.list_rules(await self._owner(request), str(flag_id))
        return json_response(rules) if rules is not None else _not_found(request)

    async def add_rule(self, request: Request, flag_id: UUID) -> Response:
        owner = await self._owner(request)
        body = cast(RuleInput, (await _validate_body(RuleInput)(request)).body)
        rule = await self.flags.add_rule(owner, str(flag_id), body)
        return json_response(rule, 201) if rule is not None else _not_found(request)

    async def delete_rule(
        self, request: Request, flag_id: UUID, rule_id: UUID
    ) -> Response:
        removed = await self.flags.delete_rule(
            await self._owner(request), str(flag_id), str(rule_id)
        )
        return Response(status_code=204) if removed else _not_found(request, rule=True)
