"""Loopback fixture servers for developing with Molecule's mock API contract."""

import asyncio
import json
import logging
import math
import re
import socket
from collections.abc import Awaitable, Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal, NotRequired, TypedDict, cast
from urllib.parse import unquote

import uvicorn
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from molecule_api.js_values import js_json_stringify, js_number, js_object_keys
from molecule_api.mock_server_generation import synthesize_single_object
from molecule_api.mock_server_scanner import (
    HandlerEndpoint,
    resolve_handlers_path,
    scan_handlers,
    workspace_root,
)

type State = Literal["success", "empty", "error", "unauthorized"]
type JSON = None | bool | int | float | str | list[JSON] | dict[str, JSON]

DEFAULT_STATES = {"success": 200, "empty": 200, "error": 500, "unauthorized": 401}
MAX_MOCK_DELAY_MS = 60_000
_METHODS = ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]
_CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": ", ".join(_METHODS),
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status",
    "Access-Control-Max-Age": "86400",
}
_ERROR = "Internal server error"
_ROUTE_TOKEN = re.compile(r"([:*])([A-Za-z_$][\w$]*)|([{}])", re.ASCII)
_LOGGER = logging.getLogger(__name__)


class Endpoint(TypedDict):
    method: str
    path: str


class Fixture(TypedDict):
    endpoint: Endpoint
    successResponse: JSON
    emptyResponse: JSON
    errorResponse: dict[str, JSON]


class SerializedFixtureSet(TypedDict):
    appType: str
    endpoints: list[tuple[str, Fixture]]


class AppDataPool(TypedDict):
    appType: str
    resources: dict[str, list[JSON]]
    reports: NotRequired[dict[str, JSON]]


type FixtureFingerprint = tuple[tuple[str, int, int], ...]
_POOL_CACHE: dict[tuple[str, Path], tuple[FixtureFingerprint, AppDataPool]] = {}


@dataclass(frozen=True)
class ResponseState:
    state: State = "success"
    delay: float | None = None
    status_code: int | None = None


@dataclass(frozen=True)
class FixtureRoute:
    key: str
    method: str
    path: str
    pattern: re.Pattern[str]
    param_names: tuple[str, ...]
    fixture: Fixture


@dataclass(frozen=True)
class FixtureRouteMatch:
    route: FixtureRoute
    params: dict[str, str]


def to_api_path(path: str) -> str:
    return path if path.startswith("/api") else f"/api{path}"


def param_count(path: str) -> int:
    return sum(segment.startswith(":") for segment in path.split("/"))


def compile_route_path(path: str) -> tuple[re.Pattern[str], tuple[str, ...]]:
    """Match Express parameters, segment wildcards, and optional route groups."""
    pattern: list[str] = []
    names: list[str] = []
    previous = 0
    for token in _ROUTE_TOKEN.finditer(path):
        pattern.append(re.escape(path[previous : token.start()]))
        sigil, name, brace = token.groups()
        if brace:
            pattern.append("(?:" if brace == "{" else ")?")
        else:
            names.append(name)
            pattern.append("([^/]+?)" if sigil == ":" else "(.+?)")
        previous = token.end()
    pattern.append(re.escape(path[previous:]))
    source = "".join(pattern)
    if len(source) > 1:
        source = source.removesuffix("/")
    return re.compile("^" + source + "/?$", re.IGNORECASE), tuple(names)


def compile_fixture_routes(entries: list[tuple[str, Fixture]]) -> list[FixtureRoute]:
    routes = []
    for key, fixture in entries:
        method = fixture["endpoint"]["method"].upper()
        path = to_api_path(fixture["endpoint"]["path"])
        pattern, names = compile_route_path(path)
        routes.append(FixtureRoute(key, method, path, pattern, names, fixture))
    return sorted(routes, key=lambda route: param_count(route.path))


def _decode_param(value: str) -> str:
    if re.search(r"%(?![0-9a-f]{2})", value, re.IGNORECASE):
        return value
    try:
        return unquote(value, errors="strict")
    except UnicodeError:
        return value


def match_fixture_route(
    routes: list[FixtureRoute], method: str, path: str
) -> FixtureRouteMatch | None:
    method = method.upper()
    for route in routes:
        if route.method == method and (match := route.pattern.fullmatch(path)):
            params = {
                name: _decode_param(value)
                for name, value in zip(route.param_names, match.groups(), strict=True)
                if value is not None
            }
            return FixtureRouteMatch(route, params)
    return None


def serialize_fixture_set(fixtures: SerializedFixtureSet) -> SerializedFixtureSet:
    """Keep the fields used by both the server and the browser fixture router."""
    entries = [
        (
            key,
            {
                "endpoint": {
                    "method": fixture["endpoint"]["method"],
                    "path": fixture["endpoint"]["path"],
                },
                "successResponse": fixture["successResponse"],
                "emptyResponse": fixture["emptyResponse"],
                "errorResponse": fixture["errorResponse"],
            },
        )
        for key, fixture in fixtures["endpoints"]
    ]
    return {"appType": fixtures["appType"], "endpoints": entries}


def parse_state(value: str) -> ResponseState:
    normalized = value.strip().lower()
    if normalized not in DEFAULT_STATES:
        return ResponseState()
    status = (
        DEFAULT_STATES[normalized] if normalized in {"error", "unauthorized"} else None
    )
    return ResponseState(cast(State, normalized), status_code=status)


def _fixture(
    method: str, path: str, success: JSON, empty: JSON, error: str = _ERROR
) -> Fixture:
    return {
        "endpoint": {"method": method, "path": path},
        "successResponse": success,
        "emptyResponse": empty,
        "errorResponse": {"error": error},
    }


def _cart_fixtures(path: str, rows: list[JSON]) -> list[Fixture]:
    subtotal = 0.0
    for row in rows:
        if not isinstance(row, dict):
            continue
        product = row.get("product")
        price = product.get("price") if isinstance(product, dict) else None
        quantity = row.get("quantity")
        if type(price) in {int, float}:
            subtotal += cast(float, price) * (
                cast(float, quantity) if type(quantity) in {int, float} else 1
            )
    shipping = 500 if subtotal > 0 else 0
    tax = math.floor(subtotal * 0.08 + 0.5)
    value: dict[str, JSON] = {
        "items": rows,
        "subtotal": subtotal,
        "shipping": shipping,
        "tax": tax,
        "total": subtotal + shipping + tax,
    }
    empty: dict[str, JSON] = {
        "items": [],
        "subtotal": 0,
        "shipping": 0,
        "tax": 0,
        "total": 0,
    }
    promo: dict[str, JSON] = {
        **value,
        "promoApplied": True,
        "discount": math.floor(subtotal * 0.1 + 0.5),
    }
    return [
        _fixture("GET", path, value, empty),
        _fixture("POST", path, value, value),
        _fixture("POST", f"{path}/promo", promo, value, "Invalid promo code"),
        _fixture("DELETE", f"{path}/:id", empty, empty),
    ]


def _resource_fixtures(name: str, rows: list[JSON]) -> list[Fixture]:
    path = f"/api/{name}"
    if name == "cart":
        return _cart_fixtures(path, rows)
    first = rows[0] if rows and rows[0] is not None else {}
    detail = f"{path}/:id"
    return [
        _fixture("GET", path, rows, []),
        _fixture("GET", detail, first, None),
        _fixture("POST", path, first, first),
        _fixture("PUT", detail, first, first),
        _fixture("PATCH", detail, first, first),
        _fixture("DELETE", detail, None, None),
    ]


def load_fixtures_from_directory(
    fixtures_path: str | Path, app_type: str
) -> AppDataPool | None:
    """Read the directory's resource rows and report groups."""
    directory = Path(fixtures_path)
    files = sorted(path for path in directory.glob("*.json") if path.is_file())
    if not files:
        return None
    resources: dict[str, list[JSON]] = {}
    reports: dict[str, JSON] = {}
    for path in files:
        try:
            data: JSON = json.loads(path.read_text(encoding="utf-8"))
        except (UnicodeError, json.JSONDecodeError) as error:
            raise ValueError(f"Invalid JSON in fixture file {path}: {error}") from error
        name = path.stem
        if isinstance(data, list):
            resources[name] = data
        elif isinstance(data, dict) and name in {"admin", "reports", "storefront"}:
            for key in js_object_keys(data):
                value = data[key]
                key = (key if name == "reports" else f"{name}/{key}").removeprefix("/")
                if name == "admin" and isinstance(value, list):
                    resources[key] = value
                else:
                    reports[key] = value
        elif isinstance(data, dict):
            resources[name] = [data]

    pool: AppDataPool = {"appType": app_type, "resources": resources}
    if reports:
        pool["reports"] = reports
    return pool


def get_app_data_pool(fixtures_path: str | Path, app_type: str) -> AppDataPool | None:
    """Reuse parsed data until the set of JSON files, their sizes or mtimes change."""
    directory = Path(fixtures_path)
    key = (app_type, directory.absolute())
    try:
        files = sorted(directory.glob("*.json"))
        fingerprint = tuple(
            (name, details.st_mtime_ns, details.st_size)
            for name, details in ((path.name, path.stat()) for path in files)
        )
    except OSError:
        return load_fixtures_from_directory(directory, app_type)
    cached = _POOL_CACHE.get(key)
    if cached is not None and cached[0] == fingerprint:
        return cached[1]
    pool = load_fixtures_from_directory(directory, app_type)
    if pool is None:
        _POOL_CACHE.pop(key, None)
    else:
        _POOL_CACHE[key] = (fingerprint, pool)
    return pool


def _fixture_key(fixture: Fixture) -> str:
    return f"{fixture['endpoint']['method']} {fixture['endpoint']['path']}"


def _directory_fixtures(pool: AppDataPool) -> dict[str, Fixture]:
    fixtures = [
        fixture
        for name in js_object_keys(pool["resources"])
        for fixture in _resource_fixtures(name, pool["resources"][name])
    ]
    reports = pool.get("reports", {})
    fixtures.extend(
        _fixture(
            "GET",
            f"/api/{path}" if "/" in path else f"/api/reports/{path}",
            reports[path],
            [] if isinstance(reports[path], list) else {},
        )
        for path in js_object_keys(reports)
    )
    return {_fixture_key(fixture): fixture for fixture in fixtures}


def generate_fixtures(
    fixtures_path: str | Path, app_type: str | None = None
) -> SerializedFixtureSet | None:
    label = Path(fixtures_path).name if app_type is None else app_type
    pool = get_app_data_pool(fixtures_path, label)
    if pool is None:
        return None
    return {"appType": label, "endpoints": list(_directory_fixtures(pool).items())}


def _has_report(reports: Mapping[str, JSON], name: str) -> bool:
    value = reports.get(name)
    return isinstance(value, (list, dict)) or bool(value)


def _scanned_fixture(endpoint: HandlerEndpoint, pool: AppDataPool) -> Fixture:
    method, path = endpoint["method"], endpoint["path"]
    hints = endpoint["responseHints"]
    reports = pool.get("reports", {})
    report_group = re.search(r"/reports/(.+)$", path)
    if report_group and _has_report(reports, report_group[1]):
        return _fixture(method, path, reports[report_group[1]], [])
    storefront = re.search(r"/(storefront/(.+))$", path)
    if storefront and _has_report(reports, storefront[1]):
        return _fixture(
            method,
            path,
            reports[storefront[1]],
            [] if storefront[2] == "categories" else {"data": []},
        )
    if (
        path.endswith("/cart")
        and method == "GET"
        and _has_report(reports, "storefront/cart-summary")
    ):
        return _fixture(
            method,
            path,
            reports["storefront/cart-summary"],
            {"items": [], "subtotal": 0},
        )
    fields = hints.get("responseFields")
    if method == "GET" and hints["isSingleObject"] and fields:
        return _fixture(
            method, path, synthesize_single_object(fields, pool["appType"], path), {}
        )

    resource = hints["resourceName"]
    records = pool["resources"].get(resource, pool["resources"].get(f"{resource}s", []))
    match method:
        case "GET":
            if any(token in path for token in (":id", ":itemId", ":productId")):
                return _fixture(
                    method,
                    path,
                    records[0] if records and records[0] is not None else {},
                    None,
                )
            if hints["isPaginated"]:
                page: dict[str, JSON] = {
                    "data": records,
                    "total": len(records),
                    "page": 1,
                    "limit": 20,
                }
                return _fixture(method, path, page, {**page, "data": [], "total": 0})
            return _fixture(method, path, records, [])
        case "POST" | "PUT" | "PATCH":
            record = (
                records[0]
                if records and records[0] is not None
                else {"id": "new-id" if method == "POST" else "updated-id"}
            )
            return _fixture(method, path, record, record)
        case _:
            return _fixture(method, path, None, None)


def build_fixture_set(
    app_type: str,
    endpoints: list[HandlerEndpoint],
    fixtures_path: str | Path | None = None,
) -> SerializedFixtureSet | None:
    if fixtures_path is None:
        return None
    pool = get_app_data_pool(fixtures_path, app_type)
    if pool is None:
        return None
    fixtures = {}
    for endpoint in endpoints:
        fixture = _scanned_fixture(endpoint, pool)
        fixtures[_fixture_key(fixture)] = fixture
    return {"appType": app_type, "endpoints": list(fixtures.items())}


def build_mock_fixture_set(
    app_type: str,
    fixtures_path: str | Path | None = None,
    *,
    handlers_path: str | Path | None = None,
    custom_fixtures: SerializedFixtureSet | None = None,
    logging: bool = True,
) -> SerializedFixtureSet:
    """Build portable fixtures from directory data and optional handler metadata."""
    if custom_fixtures is not None:
        return custom_fixtures
    directory = (
        fixtures_path if fixtures_path is not None else _workspace_fixtures(app_type)
    )
    if directory is None:
        raise ValueError(
            f"No fixture data available for app type {app_type}. Pass fixtures_path."
        )
    pool = get_app_data_pool(directory, app_type)
    if pool is None:
        raise ValueError(f"No fixture data available at path: {directory}")
    fixtures = _directory_fixtures(pool)
    handlers = (
        handlers_path if handlers_path is not None else resolve_handlers_path(app_type)
    )
    if handlers is not None:
        try:
            scanned = {
                f"{endpoint['method']} {endpoint['path']}": (
                    endpoint,
                    _scanned_fixture(endpoint, pool),
                )
                for endpoint in scan_handlers(handlers, app_type)["endpoints"]
            }
            directory_keys = set(fixtures)
            for endpoint, fixture in scanned.values():
                path = endpoint["path"]
                key = f"{endpoint['method']} {path if path.startswith('/api/') else '/api' + path}"
                existing = fixtures.get(key)
                if key not in directory_keys:
                    fixtures[key] = fixture
                elif (
                    existing
                    and endpoint["responseHints"]["isPaginated"]
                    and isinstance(existing["successResponse"], list)
                ):
                    records = existing["successResponse"]
                    existing["successResponse"] = {
                        "data": records,
                        "total": len(records),
                    }
                    existing["emptyResponse"] = {"data": [], "total": 0}
        except (OSError, UnicodeError) as error:
            if logging:
                _LOGGER.warning("Handler scan failed for %s: %s", handlers, error)
    return {
        "appType": app_type,
        "endpoints": list(fixtures.items()),
    }


def get_status_code(state: ResponseState, method: str) -> int:
    if state.status_code:
        return state.status_code
    if state.state == "success":
        return {"POST": 201, "DELETE": 204}.get(method, 200)
    return DEFAULT_STATES[state.state]


def get_response_body(state: ResponseState, method: str, fixture: Fixture) -> JSON:
    match state.state:
        case "success":
            return None if method == "DELETE" else fixture["successResponse"]
        case "empty":
            return fixture["emptyResponse"]
        case "error":
            return fixture["errorResponse"]
        case "unauthorized":
            return {"error": "Unauthorized"}


def fixture_response(
    fixture: Fixture, method: str, state: ResponseState
) -> tuple[int, JSON]:
    status = get_status_code(state, method)
    return status, None if status == 204 else get_response_body(state, method, fixture)


def unmatched_fixture_response(
    method: str, state: ResponseState | None
) -> tuple[int, JSON]:
    if state and state.state == "error":
        return 500, {"error": _ERROR}
    if state and state.state == "unauthorized":
        return 401, {"error": "Unauthorized"}
    method = method.upper()
    if method == "DELETE":
        return 204, None
    return 200, [] if method == "GET" else {}


def _request_option(request: Request, query: str, header: str) -> str | None:
    values = request.query_params.getlist(query)
    return (values[0] if len(values) == 1 else None) or request.headers.get(header)


def _number(value: str | None) -> float | None:
    return js_number(value) if value else None


@dataclass
class MockAPI:
    """Serve serializable fixtures through ASGI with per-request state controls."""

    fixtures: SerializedFixtureSet
    default_state: State = "success"
    default_delay: float = 0
    endpoint_states: dict[str, ResponseState] = field(default_factory=dict)
    logging: bool = True

    def __post_init__(self) -> None:
        self.routes = compile_fixture_routes(self.fixtures["endpoints"])
        self.app = Starlette(
            middleware=[Middleware(BaseHTTPMiddleware, dispatch=self._request_state)],
            routes=[
                Route("/health", self._health),
                Route("/api/{path:path}", self._respond, methods=_METHODS),
            ],
        )

    def set_state(self, key: str, state: ResponseState) -> None:
        self.endpoint_states[key] = state

    def clear_state(self, key: str) -> None:
        self.endpoint_states.pop(key, None)

    def set_default_state(self, state: State) -> None:
        self.default_state = state

    async def _health(self, request: Request) -> JSONResponse:
        return JSONResponse(
            {
                "status": "ok",
                "appType": self.fixtures["appType"],
                "endpoints": len(self.routes),
            }
        )

    async def _request_state(
        self, request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        if request.method == "OPTIONS":
            return Response(status_code=204, headers=_CORS_HEADERS)
        headers = dict(_CORS_HEADERS)
        state = ResponseState(self.default_state, self.default_delay)
        requested = _request_option(request, "_state", "X-Mock-State")
        if requested:
            normalized = requested.strip().lower()
            if normalized in DEFAULT_STATES:
                state = replace(state, state=cast(State, normalized))
            elif requested.isascii() and requested.isprintable():
                headers["X-Mock-Invalid-State"] = requested
        delay = _number(_request_option(request, "_delay", "X-Mock-Delay"))
        status = _number(_request_option(request, "_status", "X-Mock-Status"))
        if delay is not None and delay >= 0:
            state = replace(state, delay=delay)
        if status is not None and 100 <= status < 600:
            state = replace(state, status_code=int(status))
        request.state.mock_state = state
        response = await call_next(request)
        response.headers.update(headers)
        return response

    async def _respond(self, request: Request) -> Response:
        method = request.method
        state = request.state.mock_state
        headers = {}
        raw_path = request.scope.get("raw_path")
        path = (
            raw_path.decode("ascii", errors="replace")
            if raw_path is not None
            else request.url.path
        )
        match = match_fixture_route(self.routes, method, path)
        if match is None:
            headers["X-Mock-Unmatched"] = "true"
            if self.logging:
                _LOGGER.warning("No fixture matches %s %s", method, path)
            code, body = unmatched_fixture_response(method, state)
        else:
            route = match.route
            _, _, route_path = route.key.partition(" ")
            aliases = (
                route.key,
                f"{method} {to_api_path(route_path)}",
                f"{method} /{to_api_path(route_path).removeprefix('/api/')}",
            )
            override = next(
                (
                    self.endpoint_states[key]
                    for key in aliases
                    if key in self.endpoint_states
                ),
                None,
            )
            if override is not None:
                state = ResponseState(
                    override.state,
                    override.delay if override.delay is not None else state.delay,
                    override.status_code
                    if override.status_code is not None
                    else state.status_code,
                )
            if state.delay and state.delay > 0:
                if state.delay > MAX_MOCK_DELAY_MS and self.logging:
                    _LOGGER.warning(
                        "Mock fixture delay exceeds %d ms", MAX_MOCK_DELAY_MS
                    )
                await asyncio.sleep(min(state.delay, MAX_MOCK_DELAY_MS) / 1000)
            code, body = fixture_response(route.fixture, method, state)
        if body is None or code in {204, 205, 304}:
            return Response(status_code=code, headers=headers)
        return Response(
            js_json_stringify(body),
            status_code=code,
            headers=headers,
            media_type="application/json",
        )


class _FixtureServer(uvicorn.Server):
    @contextmanager
    def capture_signals(self) -> Iterator[None]:
        yield


@dataclass
class MockServer:
    api: MockAPI
    host: str
    port: int
    _server: _FixtureServer
    _task: asyncio.Task[None]

    @property
    def app_type(self) -> str:
        return self.api.fixtures["appType"]

    def set_state(self, key: str, state: ResponseState) -> None:
        self.api.set_state(key, state)

    def clear_state(self, key: str) -> None:
        self.api.clear_state(key)

    def set_default_state(self, state: State) -> None:
        self.api.set_default_state(state)

    def get_fixtures(self) -> SerializedFixtureSet:
        return self.api.fixtures

    async def close(self) -> None:
        self._server.should_exit = True
        await self._task


def _workspace_fixtures(app_type: str) -> Path | None:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", app_type):
        return None
    root = workspace_root()
    if root is None:
        return None
    candidate = root / "mlcl" / "templates" / "apps" / app_type / "api" / "fixtures"
    return candidate if candidate.is_dir() else None


async def create_mock_server(
    app_type: str,
    *,
    fixtures_path: str | Path | None = None,
    handlers_path: str | Path | None = None,
    custom_fixtures: SerializedFixtureSet | None = None,
    host: str = "127.0.0.1",
    port: int = 4000,
    default_state: State = "success",
    default_delay: float = 0,
    endpoint_states: Mapping[str, ResponseState] | None = None,
    logging: bool = True,
) -> MockServer:
    api = MockAPI(
        build_mock_fixture_set(
            app_type,
            fixtures_path,
            handlers_path=handlers_path,
            custom_fixtures=custom_fixtures,
            logging=logging,
        ),
        default_state,
        default_delay,
        dict(endpoint_states or {}),
        logging,
    )
    server = _FixtureServer(
        uvicorn.Config(
            api.app,
            host=host,
            port=port,
            access_log=logging,
            timeout_graceful_shutdown=2,
        )
    )
    with socket.create_server(
        (host, port), family=socket.AF_INET6 if ":" in host else socket.AF_INET
    ) as listener:
        bound_port = listener.getsockname()[1]
        task = asyncio.create_task(server.serve(sockets=[listener.dup()]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        await task
                        raise RuntimeError("The mock API server did not start")
                    await asyncio.sleep(0.01)
        except BaseException:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
    return MockServer(api, host, bound_port, server, task)
