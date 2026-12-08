"""Molecule origin policy and native ASGI CORS middleware."""

import os
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from ipaddress import IPv6Address
from re import Pattern
from typing import Protocol, cast, runtime_checkable
from urllib.parse import urlsplit

import httpx
from starlette.datastructures import Headers, MutableHeaders
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.bond import BondRegistry

type Origin = str | Pattern[str]
type CorsMiddleware = Callable[[ASGIApp], ASGIApp]
_FACTORY = "cors:factory"


@dataclass(frozen=True)
class CorsOptions:
    origins: tuple[Origin, ...] = ()
    methods: tuple[str, ...] = ("GET", "HEAD", "PUT", "PATCH", "POST", "DELETE")
    allowed_headers: tuple[str, ...] = ("*",)
    exposed_headers: tuple[str, ...] = ("authorization", "set-authorization")
    credentials: bool = True
    max_age: int = 600
    preflight_status: int = 204
    preflight_continue: bool = False
    allow_origin: Callable[[str], bool] | None = None


type CorsFactory = Callable[[CorsOptions], CorsMiddleware]


@runtime_checkable
class CorsFactoryProvider(Protocol):
    def create_cors(self, options: CorsOptions) -> CorsMiddleware: ...


def create_cors(options: CorsOptions) -> CorsMiddleware:
    return lambda app: MoleculeCORSMiddleware(app, options=options)


class Cors:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_cors(self, middleware: CorsOptions | CorsMiddleware) -> None:
        self._bonds.bond("cors", middleware)

    def get_cors(self) -> CorsMiddleware:
        selected = self._bonds.require("cors")
        if isinstance(selected, CorsOptions):
            return create_cors(selected)
        if not callable(selected):
            raise TypeError("The cors bond must provide options or ASGI middleware")
        return cast(CorsMiddleware, selected)

    def has_cors(self) -> bool:
        return self._bonds.is_bonded("cors")

    def set_cors_factory(self, factory: CorsFactory) -> None:
        self._bonds.bond(_FACTORY, factory)

    def get_cors_factory(self) -> CorsFactory | None:
        factory = self._bonds.get(_FACTORY)
        if factory is not None and not callable(factory):
            raise TypeError("The CORS factory must be callable")
        return cast(CorsFactory, factory) if factory is not None else None

    def create_cors_middleware(self, options: CorsOptions) -> CorsMiddleware:
        if (factory := self.get_cors_factory()) is None:
            raise LookupError("No CORS middleware factory has been bonded")
        return factory(options)


def parse_origins(raw: str) -> tuple[str, ...]:
    """Extract origins from comma-separated URLs while preserving custom schemes."""
    origins = []
    for item in map(str.strip, raw.split(",")):
        if not item:
            continue
        try:
            parsed = urlsplit(item)
            if parsed.scheme in {"http", "https"} and parsed.hostname:
                default_port = 80 if parsed.scheme == "http" else 443
                host = (
                    f"[{IPv6Address(parsed.hostname).compressed}]"
                    if ":" in parsed.hostname
                    else httpx.URL(item).raw_host.decode("ascii")
                )
                port = (
                    f":{parsed.port}" if parsed.port not in (None, default_port) else ""
                )
                item = f"{parsed.scheme}://{host}{port}"
        except (ValueError, httpx.InvalidURL):
            # Preserve a configured nonstandard origin for exact matching.
            pass
        origins.append(item)
    return tuple(dict.fromkeys(origins))


def create_default_cors_options(env: Mapping[str, str | None]) -> CorsOptions:
    """Read the default Molecule browser and mobile policy from explicit settings."""
    origins: list[Origin] = ["capacitor://localhost", "capacitor-electron://-"]
    if env.get("NODE_ENV") in {"development", "test"}:
        origins.append(re.compile(r"^https?://(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$"))
    for key in ("APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL"):
        origins.extend(parse_origins(env.get(key) or ""))
    if scheme := env.get("APP_URL_SCHEME"):
        origins.append(f"{scheme}://-")
    return CorsOptions(origins=tuple(dict.fromkeys(origins)))


def from_environment() -> CorsOptions:
    """Read the default Molecule browser and mobile connection policy."""
    return create_default_cors_options(os.environ)


class MoleculeCORSMiddleware(CORSMiddleware):
    """Apply Starlette CORS with Molecule's origin and preflight defaults."""

    def __init__(self, app: ASGIApp, *, options: CorsOptions):
        self._patterns = tuple(
            origin for origin in options.origins if isinstance(origin, Pattern)
        )
        self._preflight_status = options.preflight_status
        self._preflight_continue = options.preflight_continue
        self._allow_origin = options.allow_origin
        super().__init__(
            app,
            allow_origins=[
                origin for origin in options.origins if isinstance(origin, str)
            ],
            allow_methods=options.methods,
            allow_headers=options.allowed_headers,
            expose_headers=options.exposed_headers,
            allow_credentials=options.credentials,
            max_age=options.max_age,
        )

    def is_allowed_origin(self, origin: str) -> bool:
        return (
            super().is_allowed_origin(origin)
            or any(pattern.search(origin) is not None for pattern in self._patterns)
            or (self._allow_origin is not None and self._allow_origin(origin))
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            self._preflight_continue
            and scope["type"] == "http"
            and scope["method"] == "OPTIONS"
        ):
            request = Headers(scope=scope)
            if "origin" in request and "access-control-request-method" in request:
                preflight = super().preflight_response(request)
                if preflight.status_code == 200:

                    async def send_preflight(message: Message) -> None:
                        if message["type"] == "http.response.start":
                            headers = MutableHeaders(scope=message)
                            for key, value in preflight.headers.items():
                                if key == "vary":
                                    headers.add_vary_header(value)
                                elif key.startswith("access-control-"):
                                    headers[key] = value
                        await send(message)

                    await self.app(scope, receive, send_preflight)
                    return
        await super().__call__(scope, receive, send)

    def preflight_response(self, request_headers: Headers) -> Response:
        preflight = super().preflight_response(request_headers)
        if preflight.status_code != 200:
            return preflight
        headers = dict(preflight.headers)
        headers.pop("content-length", None)
        headers.pop("content-type", None)
        return Response(status_code=self._preflight_status, headers=headers)
