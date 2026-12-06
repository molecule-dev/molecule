"""Request validation dependencies and standard resource response envelopes."""

import json
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Annotated, Literal, TypedDict
from uuid import UUID

from fastapi import Request
from pydantic import (
    BaseModel,
    Field,
    TypeAdapter,
)
from pydantic import (
    ValidationError as PydanticValidationError,
)

from molecule_api.http import ApiError, json_response


class PaginationQuery(BaseModel):
    """Standard positive page parameters with request-query coercion."""

    page: Annotated[int, Field(gt=0)] = 1
    perPage: Annotated[int, Field(gt=0, le=100)] = 20
    sort: str | None = None
    order: Literal["asc", "desc"] = "desc"


class SearchQuery(PaginationQuery):
    """Pagination with an optional text search."""

    q: str | None = None


class IdParams(BaseModel):
    """Validate the resource identifier used by an ID-based route."""

    id: UUID


class ValidationIssue(TypedDict):
    field: str
    message: str
    code: str


@dataclass(frozen=True)
class ValidationSchema:
    """Requested schemas for the body, path parameters or query string."""

    body: type | TypeAdapter | None = None
    params: type | TypeAdapter | None = None
    query: type | TypeAdapter | None = None


@dataclass(frozen=True)
class ValidateOptions:
    """Override the response status or construct a custom failure payload."""

    status: int = 400
    body: Callable[[list[ValidationIssue]], object] | None = None


@dataclass(frozen=True)
class ValidationResult:
    """Validated or coerced inputs for the route handler."""

    body: object = None
    params: object = None
    query: object = None


class RequestValidationError(ApiError):
    """A validation failure compatible with the resource error middleware."""

    def __init__(self, issues: list[ValidationIssue], options: ValidateOptions) -> None:
        super().__init__(options.status, "validation.failed", "Validation failed")
        self.payload = (
            options.body(issues)
            if options.body
            else {"error": str(self), "errors": issues}
        )

    def response(self):
        return json_response(self.payload, self.status)


def _adapter(schema: type | TypeAdapter | None) -> TypeAdapter | None:
    return (
        schema
        if schema is None or isinstance(schema, TypeAdapter)
        else TypeAdapter(schema)
    )


async def _body(request: Request) -> object:
    if hasattr(request.state, "body"):
        return request.state.body
    raw = await request.body()
    return json.loads(raw) if raw else {}


def validate(
    schema: ValidationSchema, options: ValidateOptions | None = None
) -> Callable[[Request], Awaitable[ValidationResult]]:
    """Build a FastAPI dependency that validates the selected request parts in order."""
    body = _adapter(schema.body)
    params = _adapter(schema.params)
    query = _adapter(schema.query)
    configured = options or ValidateOptions()

    async def dependency(request: Request) -> ValidationResult:
        try:
            result = ValidationResult(
                body=body.validate_python(await _body(request)) if body else None,
                params=params.validate_python(request.path_params) if params else None,
                query=query.validate_python(dict(request.query_params))
                if query
                else None,
            )
        except PydanticValidationError as error:
            issues: list[ValidationIssue] = [
                {
                    "field": ".".join(map(str, issue["loc"])),
                    "message": issue["msg"],
                    "code": issue["type"],
                }
                for issue in error.errors(
                    include_input=False, include_context=False, include_url=False
                )
            ]
            raise RequestValidationError(issues, configured) from None
        except (json.JSONDecodeError, UnicodeError):
            raise RequestValidationError(
                [{"field": "", "message": "Invalid JSON body", "code": "invalid_type"}],
                configured,
            ) from None
        request.state.validated_input = result
        return result

    return dependency


def validate_body(
    schema: type | TypeAdapter, options: ValidateOptions | None = None
) -> Callable[[Request], Awaitable[ValidationResult]]:
    """Build a dependency for body-only validation."""
    return validate(ValidationSchema(body=schema), options)


def validate_params(
    schema: type | TypeAdapter, options: ValidateOptions | None = None
) -> Callable[[Request], Awaitable[ValidationResult]]:
    """Build a dependency for path-only validation."""
    return validate(ValidationSchema(params=schema), options)


def validate_query(
    schema: type | TypeAdapter, options: ValidateOptions | None = None
) -> Callable[[Request], Awaitable[ValidationResult]]:
    """Build a dependency for query-only validation."""
    return validate(ValidationSchema(query=schema), options)


def paginated[T](data: Sequence[T], total: int, page: int, per_page: int) -> dict:
    """Wrap a page of results with the shared nested pagination metadata."""
    return {
        "data": list(data),
        "pagination": {
            "page": page,
            "perPage": per_page,
            "total": total,
            "totalPages": (total + per_page - 1) // per_page,
            "hasMore": page * per_page < total,
        },
    }


def success[T](data: T) -> dict[str, T]:
    """Wrap a successful payload under data."""
    return {"data": data}


def error(message: str, issues: Sequence[dict[str, str]] | None = None) -> dict:
    """Build a validation or resource error envelope."""
    return {
        "error": message,
        **({"errors": list(issues)} if issues is not None else {}),
    }
