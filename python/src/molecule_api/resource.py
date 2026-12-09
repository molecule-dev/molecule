"""Framework-neutral request handlers and provider-independent resource CRUD."""

import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from inspect import isawaitable
from typing import Any, Literal, TypedDict
from uuid import UUID, uuid4

from fastapi import Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, ValidationError, field_validator

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row, identifier
from molecule_api.http import ApiError, json_response
from molecule_api.i18n import I18nProvider, interpolate
from molecule_api.logger import Logs
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resource_schema import partial
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Session, Sessions, unauthorized

DEFAULT_MAX_LIST_LIMIT = 100


class BaseProps(BaseModel):
    id: UUID
    createdAt: datetime
    updatedAt: datetime

    @field_validator("id", mode="before")
    @classmethod
    def uuid_input(cls, value: object) -> object:
        if isinstance(value, UUID) or (
            isinstance(value, str)
            and re.fullmatch(
                r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", value, re.IGNORECASE
            )
        ):
            return value
        raise ValueError("Expected a UUID")

    @field_validator("createdAt", "updatedAt", mode="before")
    @classmethod
    def timestamp_input(cls, value: object) -> object:
        if isinstance(value, datetime) and value.tzinfo is not None:
            return value.astimezone(UTC)
        if isinstance(value, str) and re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?Z",
            value,
        ):
            return value
        raise ValueError("Expected an ISO UTC timestamp")


class IdParam(BaseModel):
    id: str = Field(min_length=1)


class DateBounds(BaseModel):
    createdAt: datetime | None = None
    updatedAt: datetime | None = None

    @field_validator("createdAt", "updatedAt", mode="before")
    @classmethod
    def iso_date(cls, value: object) -> object:
        if value == "":
            return None
        if not isinstance(value, (str, datetime)):
            raise ValueError("Expected an ISO timestamp")  # noqa: TRY004 - Pydantic validates ValueError
        if isinstance(value, str):
            value = datetime.fromisoformat(value)
        return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


class ResourceQuery(BaseModel):
    limit: int = Field(default=100, ge=1, le=10_000)
    orderBy: Literal["createdAt", "updatedAt"] = "updatedAt"
    orderDirection: Literal["asc", "desc"] = "desc"
    before: DateBounds | None = None
    after: DateBounds | None = None


@dataclass(frozen=True)
class Resource:
    name: str
    table_name: str
    schema: type[BaseModel]

    def __post_init__(self) -> None:
        identifier(self.table_name, allow_hyphen=True)


@dataclass(frozen=True)
class ResourceResponse:
    status_code: int
    body: object = None
    headers: Mapping[str, str] = field(default_factory=dict)

    def to_http(self) -> Response:
        if self.body is None:
            return Response(status_code=self.status_code, headers=self.headers)
        result = json_response(self.body, self.status_code)
        result.headers.update(self.headers)
        return result


@dataclass(frozen=True)
class ResourceRequest:
    request: Request
    body: object = None
    query: Mapping[str, object] = field(default_factory=dict)
    params: Mapping[str, object] = field(default_factory=dict)
    session: Session | None = None


class RequestOverrides(TypedDict, total=False):
    body: object
    query: Mapping[str, object]
    params: Mapping[str, object]


type Handler = Callable[
    [ResourceRequest], ResourceResponse | Awaitable[ResourceResponse | None] | None
]
type RequestMappingResult = RequestOverrides | ResourceResponse
type RequestMapper = Callable[
    [ResourceRequest], RequestMappingResult | Awaitable[RequestMappingResult]
]
type ResponseMapper = Callable[
    [ResourceResponse, ResourceRequest], ResourceResponse | Awaitable[ResourceResponse]
]
type Endpoint = Callable[[Request], Awaitable[Response]]


@dataclass(frozen=True)
class RequestHandlerOptions:
    map_request: RequestMapper | None = None
    map_response: ResponseMapper | None = None


async def _resolve[T](value: T | Awaitable[T]) -> T:
    return await value if isawaitable(value) else value


def adapt_handler(
    handler: Handler, options: RequestHandlerOptions = RequestHandlerOptions()
) -> Handler:
    """Map request and response fields while keeping fall-through and the original request."""

    async def adapted(request: ResourceRequest) -> ResourceResponse | None:
        override: RequestMappingResult = (
            await _resolve(options.map_request(request)) if options.map_request else {}
        )
        response: ResourceResponse | None
        if isinstance(override, ResourceResponse):
            response = override
        else:
            request = replace(request, **override)
            response = await _resolve(handler(request))
        if response is not None and options.map_response is not None:
            return await _resolve(options.map_response(response, request))
        return response

    return adapted


def validation_message(error: ValidationError, *, prefix: str = "") -> str:
    return ", ".join(
        f"{prefix}{'.'.join(map(str, issue['loc']))}: {issue['msg']}"
        for issue in error.errors(
            include_url=False, include_context=False, include_input=False
        )
    )


def create_request_handler(
    handler: Handler,
    *,
    options: RequestHandlerOptions = RequestHandlerOptions(),
    sessions: Sessions | None = None,
    fallback: Endpoint | None = None,
    logs: Logs | None = None,
) -> Endpoint:
    """Wrap a structured resource handler as an ASGI endpoint."""
    adapted = adapt_handler(handler, options)

    async def handle(request: Request) -> Response:
        try:
            session = None
            if sessions is not None:
                try:
                    session = await sessions.authenticate(request)
                except ApiError as error:
                    if error.status != 401:
                        raise
            body = None
            media_type = (
                request.headers.get("content-type", "")
                .partition(";")[0]
                .strip()
                .lower()
            )
            if (
                media_type == "application/json" or media_type.endswith("+json")
            ) and await request.body():
                try:
                    body = await request.json()
                except ValueError:
                    raise ApiError(
                        400, "resource.error.badRequest", "Invalid JSON body."
                    ) from None
            query: dict[str, object] = {}
            for name, value in request.query_params.multi_items():
                if name not in query:
                    values = request.query_params.getlist(name)
                    query[name] = values if len(values) > 1 else value
            for key in ("before", "after"):
                nested = {
                    name: query.pop(f"{key}[{name}]")
                    for name in ("createdAt", "updatedAt")
                    if f"{key}[{name}]" in query
                }
                if nested:
                    query[key] = nested
            result = await _resolve(
                adapted(
                    ResourceRequest(request, body, query, request.path_params, session)
                )
            )
        except ApiError as error:
            return error.response()
        except Exception as error:  # noqa: BLE001 - replace unexpected exceptions with a public envelope
            return send_server_error(
                "resource.error.unknownError", "Unknown error.", error, logs=logs
            ).to_http()
        if result is not None:
            return result.to_http()
        if fallback is not None:
            return await fallback(request)
        return send_not_found().to_http()

    return handle


def send_error(
    status: int,
    key: str,
    fallback: str,
    *,
    i18n: I18nProvider | None = None,
    values: Mapping[str, object] | None = None,
) -> ResourceResponse:
    if i18n is not None:
        message = i18n.translate(key, values, default=fallback)
    else:
        message = interpolate(fallback, values) if values else fallback
    return ResourceResponse(status, {"error": message, "errorKey": key})


def send_unauthorized(*, i18n: I18nProvider | None = None) -> ResourceResponse:
    return send_error(401, "resource.error.unauthorized", "Unauthorized.", i18n=i18n)


def send_not_found(
    key: str = "resource.error.notFound",
    fallback: str = "Not found.",
    *,
    i18n: I18nProvider | None = None,
) -> ResourceResponse:
    return send_error(404, key, fallback, i18n=i18n)


def send_forbidden(
    key: str = "resource.error.forbidden",
    fallback: str = "Forbidden.",
    *,
    i18n: I18nProvider | None = None,
) -> ResourceResponse:
    return send_error(403, key, fallback, i18n=i18n)


def send_validation_error(
    key: str, error: ValidationError, *, prefix: str = ""
) -> ResourceResponse:
    return send_error(400, key, validation_message(error, prefix=prefix))


def send_server_error(
    key: str,
    message: str,
    error: Exception,
    *,
    i18n: I18nProvider | None = None,
    logs: Logs | None = None,
) -> ResourceResponse:
    if logs is not None:
        logs.error(message, {"errorType": type(error).__name__, "errorKey": key})
    return send_error(500, key, message, i18n=i18n)


def respond_error(
    error: Exception, fallback: ResourceResponse, *, logs: Logs | None = None
) -> ResourceResponse:
    if isinstance(error, ApiError):
        if logs is not None:
            logs.warn(  # noqa: G010, PLE1205 - Molecule logger accepts structured fields
                "Resource request returned an expected error",
                {"errorKey": error.key, "status": error.status},
            )
        response = send_error(error.status, error.key, str(error))
        return replace(response, headers=error.headers or {})
    if logs is not None:
        logs.error("Resource request failed", {"errorType": type(error).__name__})  # noqa: PLE1205 - Molecule logger accepts structured fields
    return fallback


def get_user_id(request: ResourceRequest) -> str | None:
    return (
        request.session.user_id or None
        if isinstance(request.session, Session)
        else None
    )


def require_user(request: ResourceRequest) -> str:
    if not (user := get_user_id(request)):
        raise unauthorized()
    return user


def authenticate_resource_route(handler: Handler) -> Handler:
    async def authenticated(request: ResourceRequest) -> ResourceResponse | None:
        require_user(request)
        return await _resolve(handler(request))

    return authenticated


def get_param_id(request: ResourceRequest, name: str = "id") -> str | None:
    value = request.params.get(name)
    if isinstance(value, (list, tuple)):
        value = value[0] if value else None
    return value if isinstance(value, str) else None


def query_string(value: object) -> str | None:
    return value.strip() or None if isinstance(value, str) else None


def _query_integer(value: object) -> int | None:
    if value is None:
        return None
    match = re.match(r"[+-]?[0-9]+", str(value).lstrip())
    return int(match[0][:300]) if match else None


def query_limit(value: object, maximum: int = DEFAULT_MAX_LIST_LIMIT) -> int | None:
    limit = _query_integer(value)
    return min(maximum, max(1, limit)) if limit is not None else None


def query_offset(value: object) -> int | None:
    offset = _query_integer(value)
    return max(0, offset) if offset is not None else None


def rate_limit_resource_route(
    handler: Handler,
    provider: RateLimitProvider | BondRegistry | None,
    scope: str,
    *,
    actor: Callable[[ResourceRequest], str | None] | None = None,
    logs: Logs | None = None,
) -> Handler:
    warned_missing_provider = False

    async def limited(request: ResourceRequest) -> ResourceResponse | None:
        nonlocal warned_missing_provider
        selected = (
            provider.get("rate-limit")
            if isinstance(provider, BondRegistry)
            else provider
        )
        limiter = selected if isinstance(selected, RateLimitProvider) else None
        if limiter is None and not warned_missing_provider and logs is not None:
            logs.warn(f"Rate-limit provider is unavailable for resource route {scope}")  # noqa: G010 - Molecule logger's public method
            warned_missing_provider = True
        headers = await resource_rate_limit(
            limiter, scope, request.request, actor(request) if actor else None
        )
        response = await _resolve(handler(request))
        return (
            replace(response, headers={**headers, **response.headers})
            if response
            else None
        )

    return limited


def _timestamp() -> datetime:
    now = datetime.now(UTC)
    return now.replace(microsecond=(now.microsecond // 1000) * 1000)


def _encode_props(model: BaseModel, *, exclude_unset: bool = False) -> Row:
    return {
        name: str(value) if isinstance(value, UUID) else value
        for name, value in model.model_dump(
            by_alias=True, exclude_unset=exclude_unset
        ).items()
    }


class ResourceCRUD:
    def __init__(
        self,
        resource: Resource,
        store: DataStore,
        *,
        i18n: I18nProvider | None = None,
        logs: Logs | None = None,
    ):
        self.resource = resource
        self.store = store
        self.i18n = i18n
        self.logs = logs
        self.update_schema = partial(resource.schema)

    async def create(
        self, props: object, resource_id: str | None = None
    ) -> ResourceResponse:
        if not isinstance(props, Mapping):
            return send_error(
                400,
                "resource.error.unknownError",
                "Expected an object.",
                i18n=self.i18n,
            )
        now = _timestamp()
        metadata = {
            "id": resource_id or str(uuid4()),
            "createdAt": now,
            "updatedAt": now,
        }
        try:
            validated = self.resource.schema.model_validate({**props, **metadata})
        except ValidationError as error:
            return send_validation_error("resource.error.unknownError", error)
        values = {**_encode_props(validated), **metadata}
        try:
            await self.store.create(self.resource.table_name, values)
        except Exception as error:  # noqa: BLE001 - preserve the public operation error envelope
            return self._failure("Create", error)
        return ResourceResponse(201, {"props": values})

    async def read(
        self, resource_id: str, props: Mapping[str, Any] | None = None
    ) -> ResourceResponse:
        try:
            row = (
                props
                if props and props.get("id") == resource_id
                else await self.store.find_one(self.resource.table_name, id=resource_id)
            )
        except Exception as error:  # noqa: BLE001 - preserve the public missing-resource response
            return respond_error(error, send_not_found(i18n=self.i18n), logs=self.logs)
        return (
            ResourceResponse(200, {"props": row})
            if row
            else send_not_found(i18n=self.i18n)
        )

    async def update(
        self,
        resource_id: str,
        props: object,
        *,
        schema: type[BaseModel] | None = None,
    ) -> ResourceResponse:
        if not isinstance(props, Mapping):
            return send_error(
                400,
                "resource.error.unknownError",
                "Expected an object.",
                i18n=self.i18n,
            )
        metadata = {"updatedAt": _timestamp()}
        mutable = {
            name: value
            for name, value in props.items()
            if name not in {"id", "createdAt"}
        }
        try:
            validated = (schema or self.update_schema).model_validate(
                {**mutable, **metadata}
            )
        except ValidationError as error:
            return send_validation_error("resource.error.unknownError", error)
        values = {**_encode_props(validated, exclude_unset=True), **metadata}
        try:
            if (
                await self.store.update(
                    self.resource.table_name, values, id=resource_id
                )
                is None
            ):
                return self._failure("Update")
        except Exception as error:  # noqa: BLE001 - preserve the public operation error envelope
            return self._failure("Update", error)
        return ResourceResponse(200, {"props": values})

    async def delete(self, resource_id: str) -> ResourceResponse:
        try:
            if not await self.store.delete(self.resource.table_name, id=resource_id):
                return send_not_found(i18n=self.i18n)
        except Exception as error:  # noqa: BLE001 - preserve the public operation error envelope
            return self._failure("Delete", error)
        return ResourceResponse(200, {"props": {"id": resource_id}})

    async def query(self, params: Mapping[str, object]) -> ResourceResponse:
        key = "resource.error.badRequest"
        try:
            spec = ResourceQuery.model_validate(params)
        except ValidationError as error:
            return send_validation_error(key, error, prefix="Query.")
        before = (
            spec.before.model_dump(exclude_none=True)
            if spec.before is not None
            else None
        )
        after = (
            spec.after.model_dump(exclude_none=True) if spec.after is not None else None
        )
        try:
            rows = await self.store.find_many(
                self.resource.table_name,
                order_by=spec.orderBy,
                descending=spec.orderDirection == "desc",
                limit=spec.limit,
                before=before,
                after=after,
            )
        except Exception as error:  # noqa: BLE001 - preserve the public query error envelope
            return respond_error(
                error,
                send_error(400, key, "Bad request.", i18n=self.i18n),
                logs=self.logs,
            )
        return ResourceResponse(200, rows)

    def _failure(
        self, operation: str, error: Exception | None = None
    ) -> ResourceResponse:
        fallback = send_error(
            400,
            f"resource.error.unableTo{operation}",
            f"Unable to {operation.lower()} {{{{name}}}}.",
            i18n=self.i18n,
            values={"name": self.resource.name},
        )
        return (
            respond_error(error, fallback, logs=self.logs)
            if error is not None
            else fallback
        )
