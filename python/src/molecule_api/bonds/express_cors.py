"""ASGI implementation of the Express CORS bond's wire contract."""

import os
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from functools import cached_property
from inspect import isawaitable
from re import Pattern

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.cors import (
    CorsMiddleware,
    CorsOptions,
    Origin,
    create_default_cors_options,
)
from molecule_api.cors import from_environment as environment_policy

type OriginPolicy = (
    Origin
    | bool
    | tuple[Origin | None, ...]
    | Callable[[str | None], bool | Awaitable[bool]]
)
type HeaderList = str | tuple[str, ...]


@dataclass(frozen=True)
class ExpressCorsOptions:
    origin: OriginPolicy = "*"
    methods: HeaderList = "GET,HEAD,PUT,PATCH,POST,DELETE"
    allowed_headers: HeaderList | None = None
    exposed_headers: HeaderList | None = None
    credentials: bool = False
    max_age: int | None = None
    preflight_continue: bool = False
    options_success_status: int = 204


def _header_list(value: HeaderList) -> str:
    return value if isinstance(value, str) else ",".join(value)


def _matches(origin: str | None, entry: Origin | None) -> bool:
    if isinstance(entry, Pattern):
        return origin is not None and entry.search(origin) is not None
    return entry is not None and entry == origin


def _vary(headers: MutableHeaders, field: str) -> None:
    existing = headers.getlist("vary")
    fields = [
        value.strip().lower() for header in existing for value in header.split(",")
    ]
    if "*" not in fields and field.lower() not in fields:
        headers["vary"] = ", ".join([*existing, field])


class ExpressCORSMiddleware:
    def __init__(self, app: ASGIApp, configure: Callable[[], ExpressCorsOptions]):
        self.app = app
        self._configure = configure

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        options = self._configure()
        policy = options.origin
        request = Headers(scope=scope)
        origin = request.get("origin")
        if callable(policy):
            allowed = policy(origin)
            policy = await allowed if isawaitable(allowed) else allowed
        if policy is False or policy == "":
            await self.app(scope, receive, send)
            return

        headers: dict[str, str] = {}
        vary = []
        if isinstance(policy, str):
            headers["access-control-allow-origin"] = policy
            if policy != "*":
                vary.append("Origin")
        else:
            vary.append("Origin")
            entries = policy if isinstance(policy, tuple) else (policy,)
            if origin is not None and (
                policy is True
                or any(
                    _matches(origin, entry)
                    for entry in entries
                    if not isinstance(entry, bool)
                )
            ):
                headers["access-control-allow-origin"] = origin
        if options.credentials:
            headers["access-control-allow-credentials"] = "true"
        if options.exposed_headers and (
            exposed := _header_list(options.exposed_headers)
        ):
            headers["access-control-expose-headers"] = exposed

        if scope["method"] == "OPTIONS":
            if methods := _header_list(options.methods):
                headers["access-control-allow-methods"] = methods
            if options.allowed_headers is None or options.allowed_headers == "":
                vary.append("Access-Control-Request-Headers")
                allowed_headers = request.get("access-control-request-headers")
            else:
                allowed_headers = _header_list(options.allowed_headers)
            if allowed_headers:
                headers["access-control-allow-headers"] = allowed_headers
            if options.max_age is not None:
                headers["access-control-max-age"] = str(options.max_age)
            if not options.preflight_continue:
                if vary:
                    headers["vary"] = ", ".join(vary)
                headers["content-length"] = "0"
                await Response(
                    status_code=options.options_success_status, headers=headers
                )(scope, receive, send)
                return

        async def send_cors(message: Message) -> None:
            if message["type"] == "http.response.start":
                response = MutableHeaders(scope=message)
                for key, value in headers.items():
                    response[key] = value
                for field in vary:
                    _vary(response, field)
            await send(message)

        await self.app(scope, receive, send_cors)


def create_express_cors(options: ExpressCorsOptions) -> CorsMiddleware:
    """Create the ASGI equivalent of the upstream public CORS factory."""
    return lambda app: ExpressCORSMiddleware(app, lambda: options)


def create_hono_cors(options: ExpressCorsOptions) -> CorsMiddleware:
    """Apply the portable CORS policy with explicit credentialed origins."""
    if options.credentials and (options.origin is True or options.origin == "*"):
        raise ValueError("Credentialed CORS requires an explicit origin allowlist.")
    return create_express_cors(options)


class ExpressCorsBinding:
    """Resolve the app's default CORS policy once, on its first HTTP request."""

    @cached_property
    def _options(self) -> ExpressCorsOptions:
        policy = environment_policy()
        return ExpressCorsOptions(
            origin=policy.origins,
            credentials=policy.credentials,
            exposed_headers=", ".join(policy.exposed_headers),
        )

    def __call__(self, app: ASGIApp) -> ASGIApp:
        return ExpressCORSMiddleware(app, lambda: self._options)

    _create_factory = staticmethod(create_express_cors)

    def create_cors(self, options: CorsOptions) -> CorsMiddleware:
        origin: OriginPolicy = "*" if "*" in options.origins else options.origins
        if origin != "*" and (predicate := options.allow_origin) is not None:

            def allowed(value: str | None) -> bool:
                return value is not None and (
                    predicate(value)
                    or any(_matches(value, entry) for entry in options.origins)
                )

            origin = allowed
        return self._create_factory(
            ExpressCorsOptions(
                origin=origin,
                methods=options.methods,
                allowed_headers=None
                if "*" in options.allowed_headers
                else options.allowed_headers,
                exposed_headers=options.exposed_headers,
                credentials=options.credentials,
                max_age=options.max_age,
                preflight_continue=options.preflight_continue,
                options_success_status=options.preflight_status,
            )
        )


class HonoCorsBinding(ExpressCorsBinding):
    """Serve the Hono bond's origin policy using the shared ASGI response bridge."""

    def __init__(self, env: Mapping[str, str | None] | None = None) -> None:
        self._env = dict(env) if env is not None else {}

    _create_factory = staticmethod(create_hono_cors)

    @classmethod
    def from_environment(cls) -> "HonoCorsBinding":
        return cls(os.environ)

    @cached_property
    def _options(self) -> ExpressCorsOptions:
        options = create_default_cors_options(self._env)
        if "*" in options.origins:
            raise ValueError("Credentialed CORS requires an explicit origin allowlist.")
        return ExpressCorsOptions(
            origin=options.origins,
            credentials=options.credentials,
            exposed_headers=", ".join(options.exposed_headers),
        )
