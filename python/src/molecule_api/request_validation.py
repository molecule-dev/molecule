"""Request validation dependencies and standard resource response envelopes."""

import json
import math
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
    ValidationInfo,
    field_validator,
    model_serializer,
)
from pydantic import (
    ValidationError as PydanticValidationError,
)
from pydantic.errors import PydanticInvalidForJsonSchema
from pydantic_core import ErrorDetails, PydanticCustomError

from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_number
from molecule_api.http import ApiError, json_response, validation_input_type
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
    "too_short": "too_small",
    "too_long": "too_big",
    "string_pattern_mismatch": "invalid_format",
}


def coerce_numeric_query(value: object) -> object:
    if value is None:
        return 0
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, list):
        if not value or value == [None]:
            return 0
        value = str(value[0]) if len(value) == 1 else None
    number = parse_config_number(value) if isinstance(value, str) else value
    if not isinstance(number, (int, float)) or (
        isinstance(number, float) and math.isnan(number)
    ):
        raise PydanticCustomError(
            "invalid_type", "Invalid input: expected number, received NaN"
        )
    if isinstance(number, float) and math.isinf(number):
        description = "Infinity" if number > 0 else "-Infinity"
        raise PydanticCustomError(
            "invalid_type", f"Invalid input: expected number, received {description}"
        )
    if isinstance(number, float) and not number.is_integer():
        raise PydanticCustomError(
            "invalid_type", "Invalid input: expected int, received number"
        )
    if abs(number) > _MAX_SAFE_INTEGER:
        if number < 0:
            raise PydanticCustomError(
                "too_small",
                f"Too small: expected int to be >=-{_MAX_SAFE_INTEGER}",
                {"safe_integer_violation": "negative"},
            )
        raise PydanticCustomError(
            "too_big",
            f"Too big: expected int to be <={_MAX_SAFE_INTEGER}",
            {"safe_integer_violation": "positive"},
        )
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
    def coerce_number(cls, value: object, info: ValidationInfo) -> object:
        try:
            return coerce_numeric_query(value)
        except PydanticCustomError as error:
            overflow = (error.context or {}).get("safe_integer_violation")
            if overflow == "negative":
                boundary = PydanticCustomError(
                    "too_small", "Too small: expected number to be >0"
                )
            elif overflow == "positive" and info.field_name == "perPage":
                boundary = PydanticCustomError(
                    "too_big", "Too big: expected number to be <=100"
                )
            else:
                raise
            raise PydanticValidationError.from_exception_data(
                cls.__name__,
                [
                    {"type": issue, "loc": (), "input": value}
                    for issue in (error, boundary)
                ],
            ) from None

    @field_validator("sort", "q", mode="before", check_fields=False)
    @classmethod
    def optional_text(cls, value: object) -> object:
        if value is None:
            raise PydanticCustomError(
                "invalid_type", "Invalid input: expected string, received null"
            )
        return value

    @field_validator("order", mode="before")
    @classmethod
    def valid_order(cls, value: object) -> object:
        if value not in ("asc", "desc"):
            raise PydanticCustomError(
                "invalid_value", 'Invalid option: expected one of "asc"|"desc"'
            )
        return value

    @model_serializer(mode="wrap")
    def serialize(
        self, serialize: Callable[[object], dict[str, object]]
    ) -> dict[str, object]:
        output = serialize(self)
        for field in ("sort", "q"):
            if field not in self.model_fields_set:
                output.pop(field, None)
        return output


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


def _schema_property(schema: dict, location: Sequence[str | int]) -> dict:
    node = schema
    for item in location:
        if (reference := node.get("$ref")) and reference.startswith("#/$defs/"):
            node = schema.get("$defs", {}).get(reference.removeprefix("#/$defs/"), {})
        node = (
            node.get("items", {})
            if isinstance(item, int)
            else node.get("properties", {}).get(item, {})
        )
        if not isinstance(node, dict):
            return {}
    return node


def _format_issue(issue: ErrorDetails, schema: dict | None = None) -> ValidationIssue:
    kind = issue["type"]
    message = issue["msg"]
    property_schema = _schema_property(schema, issue["loc"]) if schema else {}
    if kind in ("greater_than", "greater_than_equal", "less_than", "less_than_equal"):
        context = issue.get("ctx", {})
        context_key, operator = {
            "greater_than": ("gt", ">"),
            "greater_than_equal": ("ge", ">="),
            "less_than": ("lt", "<"),
            "less_than_equal": ("le", "<="),
        }[kind]
        adjective = "small" if operator.startswith(">") else "big"
        message = (
            f"Too {adjective}: expected number to be {operator}{context[context_key]}"
        )
    if kind in ("string_too_short", "string_too_long"):
        too_short = kind == "string_too_short"
        adjective, operator, name = (
            ("small", ">=", "min_length") if too_short else ("big", "<=", "max_length")
        )
        bound = issue.get("ctx", {})[name]
        message = (
            f"Too {adjective}: expected string to have {operator}{bound} characters"
        )
    if kind == "string_pattern_mismatch":
        message = f"Invalid string: must match pattern /{issue['ctx']['pattern']}/"
    if kind == "int_from_float":
        message = "Invalid input: expected int, received number"
    if kind == "literal_error":
        if "const" in property_schema:
            expected_literal = json.dumps(property_schema["const"], ensure_ascii=False)
            message = f"Invalid input: expected {expected_literal}"
        elif "enum" in property_schema:
            choices = "|".join(
                json.dumps(value, ensure_ascii=False) for value in property_schema["enum"]
            )
            message = f"Invalid option: expected one of {choices}"
    if kind in {"too_short", "too_long"} and property_schema.get("type") == "array":
        short = kind == "too_short"
        bound = issue["ctx"]["min_length" if short else "max_length"]
        adjective, operator = ("small", ">=") if short else ("big", "<=")
        message = f"Too {adjective}: expected array to have {operator}{bound} items"
    expected = {
        "string_type": "string",
        "int_type": "number",
        "int_parsing": "number",
        "float_type": "number",
        "list_type": "array",
        "bool_type": "boolean",
        "model_type": "object",
        "dict_type": "object",
    }.get(kind)
    if expected:
        received = validation_input_type(issue.get("input"))
        message = f"Invalid input: expected {expected}, received {received}"
    expected_type = property_schema.get("type")
    if kind == "missing" and isinstance(expected_type, str):
        expected = "number" if expected_type == "integer" else expected_type
        message = f"Invalid input: expected {expected}, received undefined"
    return {
        "field": ".".join(map(str, issue["loc"])),
        "message": message,
        "code": _ISSUE_CODES.get(
            kind, "invalid_type" if kind.endswith("_type") else kind
        ),
    }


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


def _query(request: Request) -> object:
    if hasattr(request.state, "query"):
        return request.state.query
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


def _validated_request_value(value: object) -> object:
    return value.model_dump(by_alias=True) if isinstance(value, BaseModel) else value


def _error_message(request: Request) -> str:
    bonds = getattr(request.app.state, "bonds", None)
    provider = bonds.get("i18n") if isinstance(bonds, BondRegistry) else None
    if isinstance(provider, I18nProvider):
        return provider.translate("validation.failed", default="Validation failed")
    return "Validation failed"


def validate(
    schema: ValidationSchema, options: ValidateOptions | None = None
) -> Callable[[Request], Awaitable[ValidationResult]]:
    """Validate the selected parts in order and expose their parsed values on request state."""
    body = _adapter(schema.body)
    params = _adapter(schema.params)
    query = _adapter(schema.query)
    configured = options or ValidateOptions()

    async def dependency(request: Request) -> ValidationResult:
        try:
            active = body
            parsed_body = body.validate_python(await _body(request)) if body else None
            if body:
                request.state.body = _validated_request_value(parsed_body)
            active = params
            parsed_params = (
                params.validate_python(getattr(request.state, "params", request.path_params))
                if params
                else None
            )
            if params:
                request.state.params = _validated_request_value(parsed_params)
            active = query
            parsed_query = query.validate_python(_query(request)) if query else None
            if query:
                request.state.query = _validated_request_value(parsed_query)
            result = ValidationResult(
                body=parsed_body, params=parsed_params, query=parsed_query
            )
        except PydanticValidationError as error:
            details = error.errors(include_url=False)
            issue_schema = None
            if active is not None and any(
                issue["type"] in {"missing", "literal_error", "too_short", "too_long"}
                for issue in details
            ):
                try:
                    issue_schema = active.json_schema()
                except PydanticInvalidForJsonSchema:
                    pass
            issues = [_format_issue(issue, issue_schema) for issue in details]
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
