"""Read Molecule template route definitions without executing their handlers."""

import json
import re
from pathlib import Path
from typing import NotRequired, TypedDict


class SchemaDefinition(TypedDict):
    type: str
    constraints: NotRequired[dict[str, int | bool]]
    defaultValue: NotRequired[object]
    elementType: NotRequired["SchemaDefinition"]
    enumValues: NotRequired[list[str]]
    innerType: NotRequired["SchemaDefinition"]
    shape: NotRequired[dict[str, "SchemaDefinition"]]


class ResponseHints(TypedDict):
    isList: bool
    isPaginated: bool
    hasNestedResources: bool
    resourceName: str
    isSingleObject: bool
    responseFields: NotRequired[list[str]]


class HandlerEndpoint(TypedDict):
    method: str
    path: str
    bodySchema: NotRequired[SchemaDefinition]
    requiresAuth: bool
    responseHints: ResponseHints


class HandlerScanResult(TypedDict):
    appType: str
    endpoints: list[HandlerEndpoint]
    resources: list[str]


_MOUNTS = re.compile(r"""router\.use\(\s*['"]([^'"]+)['"]\s*,\s*(\w+)\s*\)""")
_METHOD = r"router\.(get|post|put|patch|delete)\("
_ROUTE = re.compile(_METHOD + r"""\s*['"]([^'"]+)['"]\s*,\s*([\s\S]*?)\basync\b""")
_VALIDATION = re.compile(r"validateBody\(\s*(\w+)\s*\)")
_AUTH = re.compile(r"getUserId\(res\)|res\.locals\.session\??\.\s*userId")
_SCHEMA = re.compile(r"const\s+(\w+)\s*=\s*z\.object\(\{([\s\S]*?)\}\)")
_FIELD = re.compile(r"""(\w+)\s*:\s*z\.(\w+)\(([^)]*)\)([.\w()'"]*)""")
_PAGINATION = {
    "data",
    "total",
    "page",
    "limit",
    "perPage",
    "hasMore",
    "nextCursor",
    "count",
}
_TOKEN = re.compile(
    r"""'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[{}\[\](),]"""
)


def _field_schema(kind: str, args: str, modifiers: str) -> SchemaDefinition:
    for wrapper, call in (
        ("ZodOptional", ".optional()"),
        ("ZodNullable", ".nullable()"),
    ):
        if call in modifiers:
            return {
                "type": wrapper,
                "innerType": _field_schema(kind, args, modifiers.replace(call, "", 1)),
            }
    default = re.search(r"\.default\(([^)]+)\)", modifiers)
    if default:
        raw = default.group(1)
        try:
            value = json.loads(raw.replace("'", '"'))
        except json.JSONDecodeError:
            value = raw
        return {
            "type": "ZodDefault",
            "innerType": _field_schema(
                kind, args, modifiers.replace(default.group(), "", 1)
            ),
            "defaultValue": value,
        }
    match kind:
        case "string" | "number":
            constraints: dict[str, int | bool] = {}
            for bound in ("min", "max"):
                match = re.search(rf"\.{bound}\((\d+)\)", modifiers)
                if match:
                    constraints[bound] = int(match[1])
            for flag in ("positive", "int"):
                if f".{flag}()" in modifiers:
                    constraints[flag] = True
            return {"type": f"Zod{kind.title()}", "constraints": constraints}
        case "boolean":
            return {"type": "ZodBoolean"}
        case "enum":
            values = re.search(r"\[\s*([^\]]+)\s*\]", args)
            return {
                "type": "ZodEnum",
                "enumValues": [
                    clean
                    for entry in values[1].split(",")
                    if (clean := entry.strip().replace("'", "").replace('"', ""))
                ]
                if values
                else [],
            }
        case "array":
            element = re.search(r"z\.(\w+)\(", args)
            element_kind = element[1] if element else "unknown"
            return {
                "type": "ZodArray",
                "elementType": {
                    "type": f"Zod{element_kind[0].upper()}{element_kind[1:]}"
                },
            }
        case "object":
            return {"type": "ZodObject", "shape": {}}
        case _:
            return {"type": "ZodUnknown"}


def _response_fields(source: str) -> list[str]:
    depth = 0
    start = 0
    fields = []
    for token in _TOKEN.finditer(source):
        value = token.group()
        if value in {"{", "[", "("}:
            depth += 1
        elif value in {"}", "]", ")"}:
            if depth == 0:
                # This brace closes the response literal.
                value = ","
            else:
                depth -= 1
                continue
        if value == "," and depth == 0:
            name = re.match(
                r"\s*([A-Za-z_$][\w$]*)\s*(?::|$)", source[start : token.start()]
            )
            if name:
                fields.append(name[1])
            if token.group() == "}":
                return fields
            start = token.end()
    return []


def _response_hints(
    method: str, path: str, resource: str, source: str, handler: str, paginated: bool
) -> ResponseHints:
    fields: list[str] = []
    for body in re.finditer(r"res\.json\(\s*\{", handler):
        keys = _response_fields(handler[body.end() :])
        if "data" in keys and all(key in _PAGINATION for key in keys):
            paginated = True
        elif keys != ["error"] and len(keys) > len(fields):
            fields = keys
    is_single = bool(re.search(r":\w*[Ii]d\b", path))
    is_report = "/reports/" in path or "/storefront/" in path
    is_object = (
        bool(fields) and method == "GET" and not (is_single or is_report or paginated)
    )
    hints: ResponseHints = {
        "isList": method == "GET" and not (is_single or is_report or is_object),
        "isPaginated": paginated,
        "hasNestedResources": "Promise.all" in source or "findMany" in source,
        "resourceName": "reports" if is_report else resource,
        "isSingleObject": is_object,
    }
    if is_object:
        hints["responseFields"] = fields
    return hints


def scan_handlers(handlers_path: str | Path, app_type: str) -> HandlerScanResult:
    """Extract route metadata, body constraints, and response envelopes from TypeScript."""
    directory = Path(handlers_path)
    index = directory / "index.ts"
    mounts = (
        {name: prefix for prefix, name in _MOUNTS.findall(index.read_text("utf-8"))}
        if index.exists()
        else {}
    )
    result: HandlerScanResult = {"appType": app_type, "endpoints": [], "resources": []}
    for file in sorted(directory.glob("*.ts")):
        if file.name == "index.ts":
            continue
        name = file.stem
        prefix = next(
            (
                prefix
                for key, prefix in mounts.items()
                if key in {name, name.replace("-", "")}
            ),
            f"/{name}",
        )
        source = file.read_text("utf-8")
        result["resources"].append(name)
        schemas: dict[str, SchemaDefinition] = {
            key: {
                "type": "ZodObject",
                "shape": {
                    field: _field_schema(kind, args, modifiers)
                    for field, kind, args, modifiers in _FIELD.findall(body)
                },
            }
            for key, body in _SCHEMA.findall(source)
        }
        auth = _AUTH.search(source) is not None
        file_has_pagination = (
            re.search(r"res\.json\(\s*\{\s*data\s*:", source) is not None
        )
        for route in _ROUTE.finditer(source):
            method, path, middleware = route.groups()
            method = method.upper()
            full_path = re.sub(r"/{2,}", "/", prefix + ("" if path == "/" else path))
            next_route = re.search(_METHOD, source[route.end() :])
            end = route.end() + next_route.start() if next_route else len(source)
            endpoint: HandlerEndpoint = {
                "method": method,
                "path": full_path,
                "requiresAuth": auth,
                "responseHints": _response_hints(
                    method,
                    full_path,
                    name,
                    source,
                    source[route.start() : end],
                    file_has_pagination and method == "GET" and path == "/",
                ),
            }
            validation = _VALIDATION.search(middleware)
            if validation and validation[1] in schemas:
                endpoint["bodySchema"] = schemas[validation[1]]
            result["endpoints"].append(endpoint)
    return result


def workspace_root() -> Path | None:
    directory = Path.cwd()
    for root in (directory, *directory.parents[:9]):
        if (root / "mlcl").is_dir() and (root / "molecule").is_dir():
            return root
    return None


def resolve_handlers_path(app_type: str, root: str | Path | None = None) -> Path | None:
    if Path(app_type).name != app_type or app_type in {"", ".", ".."}:
        return None
    workspace = Path(root) if root is not None else workspace_root()
    if workspace is None:
        return None
    templates = workspace / "mlcl" / "templates"
    return next(
        (
            candidate
            for parent in (templates / "apps", templates)
            for source in ("src/handlers", "handlers")
            if (candidate := parent / app_type / "api" / source).is_dir()
        ),
        None,
    )
