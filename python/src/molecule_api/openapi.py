"""Compose OpenAPI 3.1 documents and validate requests against their operations."""

import json
import math
import re
from collections.abc import Callable, Mapping
from typing import Any, Literal, NotRequired, TypedDict, cast

from pydantic import BaseModel, TypeAdapter, ValidationError

type JsonSchema = Mapping[str, Any]
type SchemaInput = JsonSchema | TypeAdapter | type[BaseModel]
type Section = Literal["params", "query", "headers", "body"]


class RouteRequest(TypedDict, total=False):
    params: SchemaInput
    query: SchemaInput
    headers: SchemaInput
    body: SchemaInput
    bodyContentType: str
    bodyDescription: str


class RouteDefinition(TypedDict):
    method: str
    path: str
    summary: NotRequired[str]
    description: NotRequired[str]
    operationId: NotRequired[str]
    tags: NotRequired[list[str]]
    deprecated: NotRequired[bool]
    security: NotRequired[list[dict[str, list[str]]]]
    request: NotRequired[RouteRequest]
    response: NotRequired[Mapping[int | str, object]]


class OperationSource(TypedDict, total=False):
    params: SchemaInput
    query: SchemaInput
    headers: SchemaInput
    body: SchemaInput
    root: Mapping[str, object]


class OpenApiOperation(dict[str, Any]):
    """Operation dict with validation sources held outside its JSON form."""

    source: OperationSource | None = None


ValidationIssue = TypedDict(
    "ValidationIssue", {"in": Section, "path": str, "message": str, "code": str}
)


class ValidationSuccess(TypedDict):
    success: Literal[True]
    data: dict[str, object]


class ValidationFailure(TypedDict):
    success: Literal[False]
    errors: list[ValidationIssue]


def normalize_path(path: str) -> str:
    return re.sub(r":([A-Z_a-z0-9]+)", r"{\1}", path)


def resolve_ref(root: object, ref: str) -> object:
    if not ref.startswith("#/"):
        return None
    for part in ref[2:].split("/"):
        item = part.replace("~1", "/").replace("~0", "~")
        if isinstance(root, Mapping):
            root = root.get(item)
        elif (
            isinstance(root, list)
            and item.isascii()
            and item.isdigit()
            and len(item) < 12
            and int(item) < len(root)
        ):
            root = root[int(item)]
        else:
            return None
    return root


def define_openapi(spec: Mapping[str, Any]) -> dict[str, Any]:
    info = spec.get("info", {})
    if not info or not info.get("title") or not info.get("version"):
        raise TypeError("define_openapi requires info.title and info.version")
    return {
        "openapi": "3.1.0",
        "info": dict(info),
        **{
            key: spec[key]
            for key in ("servers",)
            if key in spec and spec[key] is not None
        },
        "paths": {
            normalize_path(path): item
            for path, item in (spec.get("paths") or {}).items()
        },
        "components": {
            "schemas": {},
            "parameters": {},
            "responses": {},
            "requestBodies": {},
            "securitySchemes": {},
            **(spec.get("components") or {}),
        },
        **{
            key: spec[key]
            for key in ("security", "tags")
            if key in spec and spec[key] is not None
        },
    }


def add_route_to_doc(
    doc: dict[str, Any], route: Mapping[str, Any], operation: Mapping[str, Any]
) -> dict[str, Any]:
    path = normalize_path(route["path"])
    doc["paths"][path] = {**doc["paths"].get(path, {}), route["method"]: operation}
    return doc


def _adapter(schema: object) -> TypeAdapter | None:
    if isinstance(schema, TypeAdapter):
        return schema
    if isinstance(schema, type) and issubclass(schema, BaseModel):
        return TypeAdapter(schema)
    return None


def to_json_schema(schema: object) -> JsonSchema:
    if isinstance(schema, Mapping):
        return schema
    adapter = _adapter(schema)
    return adapter.json_schema() if adapter is not None else {}


def _response(value: object) -> dict[str, object]:
    if isinstance(value, Mapping) and not (
        {"type", "$ref", "properties", "allOf", "anyOf", "oneOf", "enum", "const"}
        & value.keys()
    ):
        result = {"description": value.get("description", "OK")}
        if value.get("body") is not None:
            result["content"] = {
                value.get("contentType", "application/json"): {
                    "schema": to_json_schema(value["body"])
                }
            }
        if value.get("headers") is not None:
            result["headers"] = value["headers"]
        return result
    if value is None:
        return {"description": "OK"}
    return {
        "description": "OK",
        "content": {"application/json": {"schema": to_json_schema(value)}},
    }


def route_to_operation(route: RouteDefinition) -> OpenApiOperation:
    responses = route.get("response") or {"200": None}
    result = OpenApiOperation(
        responses={str(code): _response(value) for code, value in responses.items()}
    )
    for key in ("summary", "description", "operationId", "tags", "deprecated"):
        if item := route.get(key):
            result[key] = item
    if "security" in route:
        result["security"] = route["security"]
    request = route.get("request", {})
    parameters = []
    for section, location in (
        ("params", "path"),
        ("query", "query"),
        ("headers", "header"),
    ):
        schema = to_json_schema(request.get(section))
        if schema.get("type") != "object":
            continue
        required = set(schema.get("required", ()))
        for name, item in schema.get("properties", {}).items():
            param = {
                "name": name,
                "in": location,
                "required": location == "path" or name in required,
                "schema": item,
            }
            if isinstance(item.get("description"), str):
                param["description"] = item["description"]
            parameters.append(param)
    if parameters:
        result["parameters"] = parameters
    if request.get("body") is not None:
        body: dict[str, object] = {
            "required": True,
            "content": {
                request.get("bodyContentType", "application/json"): {
                    "schema": to_json_schema(request["body"])
                }
            },
        }
        if request.get("bodyDescription"):
            body["description"] = request["bodyDescription"]
        result["requestBody"] = body
    return result


def attach_operation_source(
    operation: OpenApiOperation, source: OperationSource
) -> OpenApiOperation:
    operation.source = source
    return operation


def get_operation_source(operation: Mapping[str, Any]) -> OperationSource | None:
    return operation.source if isinstance(operation, OpenApiOperation) else None


def annotate_operation(
    route: RouteDefinition,
    operation: OpenApiOperation,
    root: Mapping[str, object] | None = None,
) -> OpenApiOperation:
    request = route.get("request", {})
    sections = ("params", "query", "headers", "body")
    source = cast(
        OperationSource, {key: request.get(key) for key in sections if key in request}
    )
    if root is not None:
        source["root"] = root
    return attach_operation_source(operation, source)


def _section_schema(
    operation: Mapping[str, Any], section: Section
) -> JsonSchema | None:
    if section == "body":
        return (
            operation.get("requestBody", {})
            .get("content", {})
            .get("application/json", {})
            .get("schema")
        )
    location = {"params": "path", "query": "query", "headers": "header"}[section]
    options = [
        parameter
        for parameter in operation.get("parameters", ())
        if parameter.get("in") == location
    ]
    if not options:
        return None
    return {
        "type": "object",
        "properties": {item["name"]: item.get("schema", {}) for item in options},
        "required": [item["name"] for item in options if item.get("required")],
    }


def _is_number(value: object) -> bool:
    return type(value) in (int, float) and (
        not isinstance(value, float) or math.isfinite(value)
    )


def _matches(value: object, kind: str) -> bool:
    match kind:
        case "string":
            return isinstance(value, str)
        case "number":
            return _is_number(value)
        case "integer":
            return (
                type(value) is int
                or isinstance(value, float)
                and math.isfinite(value)
                and value.is_integer()
            )
        case "boolean":
            return type(value) is bool
        case "null":
            return value is None
        case "array":
            return isinstance(value, list)
        case "object":
            return isinstance(value, Mapping)
        case _:
            return False


def _equal(value: object, other: object) -> bool:
    return (
        type(value) is type(other) or _is_number(value) and _is_number(other)
    ) and value == other


def _validate_json(
    value: object,
    schema: JsonSchema,
    section: Section,
    path: tuple[str, ...],
    root: object,
    depth: int = 0,
) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []

    def fail(message: str, code: str, where: tuple[str, ...] = path) -> None:
        issues.append(
            {"in": section, "path": ".".join(where), "message": message, "code": code}
        )

    if depth >= 128:
        fail("schema resolution is too deeply nested", "schema_depth")
        return issues

    def check(
        item: object, rule: JsonSchema, where: tuple[str, ...] = path
    ) -> list[ValidationIssue]:
        return _validate_json(item, rule, section, where, root, depth + 1)

    if ref := schema.get("$ref"):
        resolved = resolve_ref(root, ref)
        if isinstance(resolved, Mapping):
            return check(value, resolved)
        fail(f"unresolvable $ref: {ref}", "unresolved_ref")
        return issues
    for sub in schema.get("allOf", ()):
        issues.extend(check(value, sub))
    if "anyOf" in schema:
        if not any(not check(value, rule) for rule in schema["anyOf"]):
            fail("value did not match any anyOf branch", "invalid_union")
        return issues
    if "oneOf" in schema:
        matches = sum(not check(value, rule) for rule in schema["oneOf"])
        if matches != 1:
            fail(
                f"value matched {matches} oneOf branches (expected exactly 1)",
                "invalid_union",
            )
        return issues
    if "const" in schema and not _equal(value, schema["const"]):
        fail(
            f"expected const {json.dumps(schema['const'], ensure_ascii=False)}",
            "invalid_literal",
        )
        return issues
    if "enum" in schema and not any(_equal(value, item) for item in schema["enum"]):
        fail(
            "expected one of " + ", ".join(map(str, schema["enum"])),
            "invalid_enum_value",
        )
        return issues
    kind = schema.get("type")
    if kind and not _matches(value, kind):
        fail(f"expected type {kind}", "invalid_type")
        return issues
    if kind == "object" and isinstance(value, Mapping):
        properties = schema.get("properties", {})
        for key in schema.get("required", ()):
            if key not in value:
                fail("required", "invalid_type", (*path, key))
        for key, rule in properties.items():
            if key in value:
                issues.extend(check(value[key], rule, (*path, key)))
        if schema.get("additionalProperties") is False and "properties" in schema:
            for key in value.keys() - properties.keys():
                fail("unexpected property", "unrecognized_keys", (*path, key))
    elif kind == "array" and isinstance(value, list) and "items" in schema:
        for index, item in enumerate(value):
            issues.extend(check(item, schema["items"], (*path, str(index))))
    elif kind == "string" and isinstance(value, str):
        units = len(value.encode("utf-16-le", errors="surrogatepass")) // 2
        if "minLength" in schema and units < schema["minLength"]:
            fail(f"string shorter than {schema['minLength']}", "too_small")
        if "maxLength" in schema and units > schema["maxLength"]:
            fail(f"string longer than {schema['maxLength']}", "too_big")
        if (pattern := schema.get("pattern")) and not re.search(pattern, value):
            fail(f"does not match pattern {pattern}", "invalid_string")
    elif kind in {"integer", "number"} and isinstance(value, (int, float)):
        if "minimum" in schema and value < schema["minimum"]:
            fail(f"value < minimum {schema['minimum']}", "too_small")
        if "maximum" in schema and value > schema["maximum"]:
            fail(f"value > maximum {schema['maximum']}", "too_big")
    return issues


def validate_request(
    operation: Mapping[str, Any], payload: Mapping[str, object]
) -> ValidationSuccess | ValidationFailure:
    source = get_operation_source(operation) or {}
    sections: tuple[Section, ...] = ("params", "query", "headers", "body")
    issues: list[ValidationIssue] = []
    data: dict[str, object] = {}
    for section in sections:
        supplied = (
            payload.get(section) if section == "body" else payload.get(section, {})
        )
        rule = source.get(section)
        if adapter := _adapter(rule):
            try:
                parsed = adapter.validate_python(supplied)
            except ValidationError as error:
                issues.extend(
                    {
                        "in": section,
                        "path": ".".join(map(str, item["loc"])),
                        "message": item["msg"],
                        "code": item["type"],
                    }
                    for item in error.errors(
                        include_input=False, include_context=False, include_url=False
                    )
                )
            else:
                data[section] = (
                    parsed.model_dump() if isinstance(parsed, BaseModel) else parsed
                )
            continue
        schema = (
            rule if isinstance(rule, Mapping) else _section_schema(operation, section)
        )
        failures = (
            _validate_json(supplied, schema, section, (), source.get("root"))
            if schema is not None
            else []
        )
        if failures:
            issues.extend(failures)
        elif section in payload or section != "body":
            data[section] = supplied
    return (
        {"success": False, "errors": issues}
        if issues
        else {"success": True, "data": data}
    )


def create_openapi_handler(
    doc: Mapping[str, Any],
    *,
    pretty: bool = False,
    content_type: str = "application/json; charset=utf-8",
) -> Callable[[Mapping[str, str], object], None]:
    body = json.dumps(
        dict(doc),
        ensure_ascii=False,
        indent=2 if pretty else None,
        separators=None if pretty else (",", ":"),
    )

    def handler(request: Mapping[str, str], response: Any) -> None:
        method = request.get("method", "GET").upper()
        allowed = method in {"GET", "HEAD"}
        if callable(getattr(response, "set_header", None)):
            if allowed:
                response.set_header("Content-Type", content_type)
            else:
                response.set_header("Allow", "GET, HEAD")
        status = 200 if allowed else 405
        if callable(getattr(response, "status", None)):
            response.status(status)
        else:
            response.status_code = status
        if allowed and method == "GET" and callable(getattr(response, "json", None)):
            response.json(json.loads(body))
            return
        content = (
            "Method Not Allowed" if not allowed else "" if method == "HEAD" else body
        )
        if callable(getattr(response, "send", None)):
            response.send(content)
        elif callable(getattr(response, "end", None)):
            response.end(content or None)

    return handler
