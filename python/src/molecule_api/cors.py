"""Molecule origin policy and native ASGI CORS middleware."""

import os
import re
from dataclasses import dataclass
from re import Pattern
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import Response
from starlette.types import ASGIApp

type Origin = str | Pattern[str]


@dataclass(frozen=True)
class CorsOptions:
    origins: tuple[Origin, ...] = ()
    methods: tuple[str, ...] = ("GET", "HEAD", "PUT", "PATCH", "POST", "DELETE")
    allowed_headers: tuple[str, ...] = ("*",)
    exposed_headers: tuple[str, ...] = ("authorization", "set-authorization")
    credentials: bool = True
    max_age: int = 600
    preflight_status: int = 204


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
                    f"[{parsed.hostname}]"
                    if ":" in parsed.hostname
                    else parsed.hostname
                )
                port = (
                    f":{parsed.port}" if parsed.port not in (None, default_port) else ""
                )
                item = f"{parsed.scheme}://{host}{port}"
        except ValueError:
            # Preserve a configured nonstandard origin for exact matching.
            pass
        origins.append(item)
    return tuple(dict.fromkeys(origins))


def from_environment() -> CorsOptions:
    """Read the default Molecule browser and mobile connection policy."""
    origins: list[Origin] = ["capacitor://localhost", "capacitor-electron://-"]
    if os.getenv("NODE_ENV") in {"development", "test"}:
        origins.append(re.compile(r"^https?://(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$"))
    for key in ("APP_ORIGIN", "SITE_ORIGIN", "CORS_ORIGIN", "APP_URL"):
        origins.extend(parse_origins(os.getenv(key, "")))
    if scheme := os.getenv("APP_URL_SCHEME"):
        origins.append(f"{scheme}://-")
    return CorsOptions(origins=tuple(dict.fromkeys(origins)))


class MoleculeCORSMiddleware(CORSMiddleware):
    """Apply Starlette CORS with Molecule's origin and preflight defaults."""

    def __init__(self, app: ASGIApp, *, options: CorsOptions):
        self._patterns = tuple(
            origin for origin in options.origins if isinstance(origin, Pattern)
        )
        self._preflight_status = options.preflight_status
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
        return super().is_allowed_origin(origin) or any(
            pattern.search(origin) is not None for pattern in self._patterns
        )

    def preflight_response(self, request_headers: Headers) -> Response:
        preflight = super().preflight_response(request_headers)
        if preflight.status_code != 200:
            return preflight
        headers = dict(preflight.headers)
        headers.pop("content-length", None)
        headers.pop("content-type", None)
        return Response(status_code=self._preflight_status, headers=headers)
