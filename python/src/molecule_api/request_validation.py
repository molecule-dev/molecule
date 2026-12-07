"""Request validation dependencies and standard resource response envelopes."""

import json
import re
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Annotated, Literal, TypedDict

from fastapi import Request
from pydantic import (
    AfterValidator,
    BaseModel,
    Field,
    TypeAdapter,
    field_validator,
)
from pydantic import (
    ValidationError as PydanticValidationError,
)
from pydantic_core import PydanticCustomError

from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_number
from molecule_api.http import ApiError, json_response
from molecule_api.i18n import I18nProvider

_MAX_SAFE_INTEGER = 2**53 - 1
_UUID = re.compile(
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)",
    re.IGNORECASE | re.ASCII,
)
_ISSUE_CODES = {
    "missing": "invalid_type",
    "int_parsing": "invalid_type",
    "int_from_float": "invalid_type",
    "literal_error": "invalid_value",
    "greater_than": "too_small",
    "greater_than_equal": "too_small",
    "less_than": "too_big",
    "less_than_equal": "too_big",
    "string_too_short": "too_small",
    "string_too_long": "too_big",
    "string_pattern_mismatch": "invalid_format",
}


def coerce_numeric_query(value: object) -> object:
    if value is None:
        return 0
    if not isinstance(value, str):
        return value
    number = None if "_" in value else parse_config_number(value)
    if number is None:
        raise PydanticCustomError("invalid_type", "Invalid numeric query value")
    return number


def _validate_uuid(value: str) -> str:
    if not _UUID.fullmatch(value):
        raise PydanticCustomError("invalid_format", "Invalid UUID")
    return value


UuidString = Annotated[str, AfterValidator(_validate_uuid)]


class PaginationQuery(BaseModel):
    """Standard positive page parameters with request-query coercion."""

    page: Annotated[int, Field(gt=0, le=_MAX_SAFE_INTEGER)] = 1
    perPage: Annotated[int, Field(gt=0, le=100)] = 20
    sort: str | None = None
    order: Literal["asc", "desc"] = "desc"

    @field_validator("page", "perPage", mode="before")
    @classmethod
    def coerce_number(cls, value: object) -> object:
        return coerce_numeric_query(value)


class SearchQuery(PaginationQuery):
    """Pagination with an optional text search."""

    q: str | None = None


class IdParams(BaseModel):
    """Validate the resource identifier used by an ID-based route."""

    id: UuidString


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

    def __init__(
        self,
        issues: list[ValidationIssue],
        options: ValidateOptions,
        message: str = "Validation failed",
    ) -> None:
        super().__init__(options.status, "validation.failed", message)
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


def _query(request: Request) -> dict[str, str | list[str]]:
    result: dict[str, str | list[str]] = {}
    for name, value in request.query_params.multi_items():
        previous = result.get(name)
        if isinstance(previous, list):
            previous.append(value)
        elif previous is not None:
            result[name] = [previous, value]
        else:
            result[name] = value
    return result


def _error_message(request: Request) -> str:
    bonds = getattr(request.app.state, "bonds", None)
    provider = bonds.get("i18n") if isinstance(bonds, BondRegistry) else None
    if isinstance(provider, I18nProvider):
        return provider.translate("validation.failed", default="Validation failed")
    return "Validation failed"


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
                query=query.validate_python(_query(request)) if query else None,
            )
        except PydanticValidationError as error:
            issues: list[ValidationIssue] = [
                {
                    "field": ".".join(map(str, issue["loc"])),
                    "message": issue["msg"],
                    "code": _ISSUE_CODES.get(
                        issue["type"],
                        "invalid_type"
                        if issue["type"].endswith("_type")
                        else issue["type"],
                    ),
                }
                for issue in error.errors(
                    include_input=False, include_context=False, include_url=False
                )
            ]
            raise RequestValidationError(
                issues, configured, _error_message(request)
            ) from None
        except (json.JSONDecodeError, UnicodeError):
            raise RequestValidationError(
                [{"field": "", "message": "Invalid JSON body", "code": "invalid_type"}],
                configured,
                _error_message(request),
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
