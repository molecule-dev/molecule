"""ASGI counterparts to the portable Hono server and default bond setup."""

from collections.abc import Awaitable, Callable, Iterable, Mapping
from contextlib import asynccontextmanager
from inspect import isawaitable

from fastapi import APIRouter, FastAPI, Request, Response

from molecule_api.body_parser import BodyParser
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import HonoBodyParser
from molecule_api.bonds.credentials import ScryptPassword
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.env_config import EnvConfig
from molecule_api.bonds.express_cors import HonoCorsBinding
from molecule_api.bonds.hono_cookies import HonoCookieParser, create_hono_cookie_parser
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.bonds.webcrypto_jwt import WebCryptoJwt
from molecule_api.cookie_parser import CookieParsers
from molecule_api.cors import Cors
from molecule_api.database import Database, DataStore
from molecule_api.database_provider import Databases
from molecule_api.emails import Emails, EmailTransport
from molecule_api.error_tracking import ErrorTracking
from molecule_api.http import ApiError, apply_security_headers, json_response, private_error_response
from molecule_api.i18n import I18n
from molecule_api.jwt import Jwt
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.device_service import DeviceService
from molecule_api.secrets import Secrets
from molecule_api.server import create_app, health_response, install_error_tracking_middleware
from molecule_api.session import AuthOptions


def setup_default_hono_bonds(
    env: Mapping[str, str | None],
    *,
    bonds: BondRegistry | None = None,
    pool: Database | None = None,
    store: DataStore | None = None,
    email: EmailTransport | None = None,
    rate_limit: RateLimitProvider | None = None,
) -> BondRegistry:
    """Configure portable sessions and middleware from explicit hosting settings."""
    if (pool is None) != (store is None):
        raise ValueError("Provide the database pool and store together.")
    secret = env.get("JWT_HMAC_SECRET")
    if not secret:
        raise ValueError("JWT_HMAC_SECRET is required for the portable API.")
    tokens = WebCryptoJwt(secret)
    cookie_parser = HonoCookieParser(env.get("SESSION_SECRET"))
    cors_provider = HonoCorsBinding(env)
    registry = BondRegistry() if bonds is None else bonds
    registry.bond(
        "config",
        EnvConfig(
            {key: value for key, value in env.items() if value is not None},
            locale=I18n(registry),
        ),
    )
    if pool is not None and store is not None:
        databases = Databases(registry)
        databases.set_pool(pool)
        databases.set_store(store)
        Secrets(registry).register_provider_definitions(pool)
    registry.bond("device", DeviceService(store, registry))
    Jwt(registry).set_async_provider(tokens)
    Secrets(registry).register_provider_definitions(tokens)
    registry.bond("password", ScryptPassword())
    registry.bond("rate-limit", MemoryRateLimit() if rate_limit is None else rate_limit)
    Emails(registry).set_transport(EmailCapture() if email is None else email)
    body = HonoBodyParser()
    BodyParser(registry).set_provider(body)
    BodyParser(registry).set_json_parser_factory(body.create_json_parser)
    cookies = CookieParsers(registry)
    cookies.set_cookie_parser(cookie_parser)
    cookies.set_cookie_parser_factory(create_hono_cookie_parser)
    cors = Cors(registry)
    cors.set_cors(cors_provider)
    cors.set_cors_factory(cors_provider.create_cors)
    return registry


async def create_hono_server(
    bonds: BondRegistry,
    *,
    mount: Callable[[APIRouter], APIRouter | Awaitable[APIRouter | None] | None],
    setup: Callable[[], Awaitable[None] | None] | None = None,
    before_body_parser: Callable[[FastAPI], Awaitable[None] | None] | None = None,
    client_address: Callable[[Request], str | None] | None = None,
    resources: Iterable[str] = (),
    production: bool = False,
) -> FastAPI:
    """Mount the API prefix, portable middleware, and health route in ASGI."""
    if setup is not None:
        configured = setup()
        if isawaitable(configured):
            await configured
    body, cookies, cors = BodyParser(bonds), CookieParsers(bonds), Cors(bonds)
    if not (body.has_provider() and cookies.has_cookie_parser() and cors.has_cors()):
        raise RuntimeError(
            "Wire the body parser, cookie parser, and CORS bonds before creating the server."
        )

    async def portable_response(
        request: Request, call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        try:
            return await call_next(request)
        except ApiError as error:
            return private_error_response(error)
        except Exception:  # noqa: BLE001 - untagged route errors cannot expose request data.
            ErrorTracking(bonds).capture_exception(
                RuntimeError("An API request failed."),
                {"tags": {"source": "hono"}, "request": {"method": request.method}},
            )
            return json_response({"error": "Internal Server Error"}, 500)

    databases = Databases(bonds)
    has_pool = databases.has_pool()
    if has_pool or tuple(resources):
        backend = create_app(
            bonds, resources, auth=AuthOptions(secure=production), portable_errors=True,
        )
    else:
        backend = FastAPI(openapi_url=None)
        backend.add_middleware(body.wrap)
        install_error_tracking_middleware(backend, ErrorTracking(bonds))
        backend.middleware("http")(portable_response)
        backend.get("/health")(_health)
        backend.state.bonds = bonds

    router = APIRouter()
    selected = mount(router)
    if isawaitable(selected):
        selected = await selected
    backend.include_router(router if selected is None else selected, prefix="/api")

    if before_body_parser is None:
        app = backend
        if not has_pool:
            app.add_middleware(cookies.wrap)
            app.add_middleware(cors.get_cors())
    else:

        @asynccontextmanager
        async def lifespan(_: FastAPI):
            async with backend.router.lifespan_context(backend):
                yield

        app = FastAPI(lifespan=lifespan, openapi_url=None)
        app.state.bonds = bonds
        prepared = before_body_parser(app)
        if isawaitable(prepared):
            await prepared
        app.mount("/", backend)
        app.add_middleware(cookies.wrap)
        app.add_middleware(cors.get_cors())

    @app.middleware("http")
    async def security_headers(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        if (
            client_address is not None
            and (address := client_address(request)) is not None
        ):
            client = request.client
            request.scope["client"] = (address, client.port if client else 0)
        path = request.scope["path"]
        if len(path) > 1 and path.endswith("/"):
            request.scope["path"] = path[:-1]
        response = await portable_response(request, call_next)
        apply_security_headers(response.headers, production=production)
        return response

    return app


async def _health() -> Response:
    return health_response()
