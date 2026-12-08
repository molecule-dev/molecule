"""Loopback fixture servers for developing with Molecule's mock API contract."""

import asyncio
import json
import logging
import math
import re
import socket
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal, TypedDict, cast

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

type State = Literal["success", "empty", "error", "unauthorized"]
type JSON = None | bool | int | float | str | list[JSON] | dict[str, JSON]

DEFAULT_STATES = {"success": 200, "empty": 200, "error": 500, "unauthorized": 401}
MAX_MOCK_DELAY_MS = 60_000
_METHODS = ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"]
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


@dataclass(frozen=True)
class ResponseState:
    state: State = "success"
    delay: float | None = None
    status_code: int | None = None


@dataclass(frozen=True)
class FixtureRoute:
    key: str
    method: str
    pattern: re.Pattern[str]
    fixture: Fixture


def to_api_path(path: str) -> str:
    return (
        path
        if path.startswith("/api/") or path == "/api"
        else f"/api/{path.lstrip('/')}"
    )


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
    pattern.append(re.escape(path[previous:]).rstrip("/"))
    return re.compile("^" + "".join(pattern) + "/?$", re.IGNORECASE), tuple(names)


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
    first = rows[0] if rows else {}
    detail = f"{path}/:id"
    return [
        _fixture("GET", path, rows, []),
        _fixture("GET", detail, first, None),
        _fixture("POST", path, first, first),
        _fixture("PUT", detail, first, first),
        _fixture("PATCH", detail, first, first),
        _fixture("DELETE", detail, None, None),
    ]


def build_mock_fixture_set(
    app_type: str, fixtures_path: str | Path
) -> SerializedFixtureSet:
    """Convert a directory of resource and report JSON fixtures to portable routes."""
    directory = Path(fixtures_path)
    files = sorted(path for path in directory.glob("*.json") if path.is_file())
    if not files:
        raise ValueError(f"No fixture data available at path: {directory}")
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
            for key, value in data.items():
                key = (key if name == "reports" else f"{name}/{key}").lstrip("/")
                if name == "admin" and isinstance(value, list):
                    resources[key] = value
                else:
                    path_key = key if "/" in key else f"reports/{key}"
                    reports[path_key] = value
        elif isinstance(data, dict):
            resources[name] = [data]

    fixtures = [
        fixture
        for name, rows in resources.items()
        for fixture in _resource_fixtures(name, rows)
    ]
    fixtures.extend(
        _fixture("GET", f"/api/{path}", data, [] if isinstance(data, list) else {})
        for path, data in reports.items()
    )
    return {
        "appType": app_type,
        "endpoints": [
            (f"{fixture['endpoint']['method']} {fixture['endpoint']['path']}", fixture)
            for fixture in fixtures
        ],
    }


def _status(method: str, state: ResponseState) -> int:
    if state.status_code is not None:
        return state.status_code
    if state.state == "success":
        return {"POST": 201, "DELETE": 204}.get(method, 200)
    return DEFAULT_STATES[state.state]


def fixture_response(
    fixture: Fixture, method: str, state: ResponseState
) -> tuple[int, JSON]:
    status = _status(method, state)
    if status == 204 or (state.state == "success" and method == "DELETE"):
        return status, None
    match state.state:
        case "success":
            return status, fixture["successResponse"]
        case "empty":
            return status, fixture["emptyResponse"]
        case "error":
            return status, fixture["errorResponse"]
        case "unauthorized":
            return status, {"error": "Unauthorized"}


def _unmatched(method: str, state: State) -> tuple[int, JSON]:
    if state == "error":
        return 500, {"error": _ERROR}
    if state == "unauthorized":
        return 401, {"error": "Unauthorized"}
    if method == "DELETE":
        return 204, None
    return 200, [] if method == "GET" else {}


def _request_option(request: Request, query: str, header: str) -> str | None:
    values = request.query_params.getlist(query)
    return (values[0] if len(values) == 1 else None) or request.headers.get(header)


def _number(value: str | None) -> float | None:
    try:
        return float(value) if value is not None else None
    except ValueError:
        return None


@dataclass
class MockAPI:
    """Serve serializable fixtures through ASGI with per-request state controls."""

    fixtures: SerializedFixtureSet
    default_state: State = "success"
    default_delay: float = 0
    endpoint_states: dict[str, ResponseState] = field(default_factory=dict)
    logging: bool = True

    def __post_init__(self) -> None:
        self.routes = [
            FixtureRoute(
                key,
                fixture["endpoint"]["method"].upper(),
                compile_route_path(to_api_path(fixture["endpoint"]["path"]))[0],
                fixture,
            )
            for key, fixture in self.fixtures["endpoints"]
        ]
        self.routes.sort(
            key=lambda route: sum(
                segment.startswith(":")
                for segment in route.fixture["endpoint"]["path"].split("/")
            )
        )
        self.app = Starlette(
            routes=[
                Route("/health", self._health),
                Route("/api", self._respond, methods=_METHODS),
                Route("/api/{path:path}", self._respond, methods=_METHODS),
            ]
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

    async def _respond(self, request: Request) -> Response:
        headers = {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": ", ".join(_METHODS),
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Mock-State, X-Mock-Delay, X-Mock-Status",
            "Access-Control-Max-Age": "86400",
        }
        method = request.method
        if method == "OPTIONS":
            return Response(status_code=204, headers=headers)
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

        raw_path = request.scope.get("raw_path")
        path = (
            raw_path.decode("ascii", errors="replace")
            if raw_path is not None
            else request.url.path
        )
        route = next(
            (
                route
                for route in self.routes
                if route.method == method and route.pattern.fullmatch(path)
            ),
            None,
        )
        if route is None:
            headers["X-Mock-Unmatched"] = "true"
            if self.logging:
                _LOGGER.warning("No fixture matches %s %s", method, path)
            code, body = _unmatched(method, state.state)
        else:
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
        if body is None:
            return Response(status_code=code, headers=headers)
        return JSONResponse(body, status_code=code, headers=headers)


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
    directory = Path.cwd()
    for root in (directory, *directory.parents[:9]):
        mlcl = root / "mlcl"
        if mlcl.is_dir() and (root / "molecule").is_dir():
            candidate = mlcl / "templates" / "apps" / app_type / "api" / "fixtures"
            return candidate if candidate.is_dir() else None
    return None


async def create_mock_server(
    app_type: str,
    *,
    fixtures_path: str | Path | None = None,
    custom_fixtures: SerializedFixtureSet | None = None,
    host: str = "127.0.0.1",
    port: int = 4000,
    default_state: State = "success",
    default_delay: float = 0,
    endpoint_states: Mapping[str, ResponseState] | None = None,
    logging: bool = True,
) -> MockServer:
    if custom_fixtures is None:
        if fixtures_path is None:
            fixtures_path = _workspace_fixtures(app_type)
        if fixtures_path is None:
            raise ValueError(
                f"No fixture data available for app type {app_type}. Pass fixtures_path."
            )
        custom_fixtures = build_mock_fixture_set(app_type, fixtures_path)
    api = MockAPI(
        custom_fixtures,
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
