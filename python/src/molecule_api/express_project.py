"""FastAPI equivalents of the canonical Express server factory and its hooks."""

import asyncio
import logging
import os
import signal
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
)
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager
from datetime import UTC, datetime, timedelta
from html import escape
from inspect import isawaitable
from ipaddress import ip_address
from math import ceil
from pathlib import Path
from socket import socket
from tempfile import TemporaryDirectory
from threading import current_thread, main_thread
from types import FrameType
from uuid import uuid4

import uvicorn
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import APIRouter, FastAPI, Request, Response
from fastapi.exception_handlers import http_exception_handler
from fastapi.responses import HTMLResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from molecule_api.body_parser import BodyParser
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_lifecycle import (
    ASGILifecycle,
    LifecycleMiddleware,
    check_healthcheck_consistency,
    resolve_flip_wait_ms,
    resolve_healthcheck_declaration,
    resolve_lifecycle_number,
)
from molecule_api.cookie_parser import CookieParsers
from molecule_api.cors import Cors
from molecule_api.database_provider import Databases
from molecule_api.error_tracking import ErrorTracking
from molecule_api.http import (
    ApiError,
    SecurityHeadersMiddleware,
    json_response,
    private_error_response,
)
from molecule_api.js_values import js_decimal_prefix
from molecule_api.process_lifecycle import (
    ProcessLifecycle,
    ProcessLifecycleProvider,
    Work,
)
from molecule_api.realtime import ASGIRealtimeProvider, Realtime
from molecule_api.secrets import Secrets, log_config_report
from molecule_api.server import (
    close_bond,
    create_app,
    health_response,
    install_error_tracking_middleware,
    lifecycle_live_response,
    lifecycle_ready_response,
)
from molecule_api.session import AuthOptions

type AppHook = Callable[[FastAPI], Awaitable[None] | None]
type RouterLoader = Callable[[], Awaitable[APIRouter] | APIRouter]
type ServerCreatedHook = Callable[[uvicorn.Server], Awaitable[None] | None]
_SERVER_HOOKS = "express:server-created"
logger = logging.getLogger(__name__)


class ExpressUnauthorized(PermissionError):
    """Request the canonical Express unauthorized response from a Python route."""

    def __init__(self, *, punctuation: bool = False) -> None:
        super().__init__("Unauthorized." if punctuation else "Unauthorized")


async def _complete[T](result: T | Awaitable[T]) -> T:
    return await result if isawaitable(result) else result


async def _unauthorized(_request: Request, error: ExpressUnauthorized) -> Response:
    return HTMLResponse(str(error), status_code=401)


async def _tagged_error(_request: Request, error: ApiError) -> Response:
    return private_error_response(error)


async def _http_error(request: Request, error: StarletteHTTPException) -> Response:
    if error.status_code == 404 and "route" not in request.scope:
        path = escape(
            request.scope.get("raw_path", request.url.path.encode()).decode(
                "ascii", "replace"
            )
        )
        return HTMLResponse(
            '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
            "<title>Error</title>\n</head>\n<body>\n"
            f"<pre>Cannot {request.method} {path}</pre>\n</body>\n</html>\n",
            status_code=404,
            headers={"Content-Security-Policy": "default-src 'none'"},
        )
    return await http_exception_handler(request, error)


async def _health() -> Response:
    return health_response()


def _standalone_app(
    bonds: BondRegistry,
    lifecycle: ProcessLifecycleProvider | None,
    draining_response_headers: Callable[[Request], Mapping[str, str]] | None,
) -> FastAPI:
    realtime = Realtime(bonds)
    provider = realtime.get_provider() if realtime.has_provider() else None

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        async with AsyncExitStack() as stack:
            if callable(close := getattr(provider, "close", None)):
                stack.push_async_callback(close_bond, close)
            if lifecycle is not None:
                stack.push_async_callback(lifecycle.run_shutdown_hooks)
            if callable(start := getattr(provider, "start_application", None)):
                await start()
            if lifecycle is not None:
                lifecycle.mark_ready()
            try:
                yield
            finally:
                if lifecycle is not None:
                    lifecycle.start_draining()
                    await lifecycle.run_drain_hooks()

    app = FastAPI(lifespan=lifespan, openapi_url=None)
    install_error_tracking_middleware(app, ErrorTracking(bonds))
    if isinstance(provider, ASGIRealtimeProvider):
        provider.mount(app)
    app.get("/health")(_health)
    if lifecycle is None:
        return app

    @app.get("/health/live")
    async def live() -> Response:
        return await lifecycle_live_response(lifecycle)

    @app.get("/health/ready")
    async def ready(request: Request) -> Response:
        return await lifecycle_ready_response(
            lifecycle, request, draining_response_headers
        )

    return app


def create_server_factory(
    bonds: BondRegistry,
    *,
    setup_bonds: Work,
    run_migrations: Work,
    get_router: RouterLoader,
    pre_body_parser: AppHook | None = None,
    post_bonds_setup: Work | None = None,
    pre_api_router: AppHook | None = None,
    lifecycle_enabled: bool = True,
    draining_response_headers: Callable[[Request], Mapping[str, str]] | None = None,
    resources: Iterable[str] = (),
    production: bool | None = None,
) -> Callable[[], Awaitable[FastAPI]]:
    """Bind Express-style startup hooks to an application-scoped ASGI factory."""
    selected = tuple(resources)

    async def create() -> FastAPI:
        process = ProcessLifecycle(bonds)
        if lifecycle_enabled:
            process.set_provider(ASGILifecycle())
        await _complete(run_migrations())
        await _complete(setup_bonds())
        if post_bonds_setup is not None:
            await _complete(post_bonds_setup())
        lifecycle = process.get_provider() if lifecycle_enabled else None
        router = await _complete(get_router())
        body, cookies, cors = BodyParser(bonds), CookieParsers(bonds), Cors(bonds)
        if not (
            body.has_provider() and cookies.has_cookie_parser() and cors.has_cors()
        ):
            raise RuntimeError(
                "Wire the body parser, cookie parser, and CORS bonds before opening the API."
            )
        secure = (
            os.getenv("NODE_ENV") == "production" if production is None else production
        )
        if selected or Databases(bonds).has_pool():
            backend = create_app(
                bonds,
                selected,
                auth=AuthOptions(secure=secure),
                migrate=False,
                portable_errors=True,
                framework="express",
                use_bond_middleware=False,
                lifecycle_mode="external" if lifecycle_enabled else "disabled",
                draining_response_headers=draining_response_headers,
            )
        else:
            backend = _standalone_app(bonds, lifecycle, draining_response_headers)
        backend.state.bonds = bonds

        if pre_body_parser is None:
            app = backend
            app.add_middleware(cors.get_cors())
            app.add_middleware(cookies.wrap)
            app.add_middleware(body.wrap)
        else:
            backend.add_middleware(body.wrap)

            @asynccontextmanager
            async def lifespan(_: FastAPI):
                async with backend.router.lifespan_context(backend):
                    yield

            app = FastAPI(lifespan=lifespan, openapi_url=None)
            app.state.bonds = bonds
            if hasattr(backend.state, "store"):
                app.state.store = backend.state.store
            await _complete(pre_body_parser(app))
            app.mount("/", backend)
            app.add_middleware(cookies.wrap)
            app.add_middleware(cors.get_cors())

        if pre_api_router is not None:
            existing = len(backend.router.routes)
            await _complete(pre_api_router(backend))
            routes = backend.router.routes
            routes[:] = routes[existing:] + routes[:existing]
        backend.include_router(router, prefix="/api")

        for layer in {app, backend}:
            layer.add_exception_handler(ApiError, _tagged_error)
            layer.add_exception_handler(ExpressUnauthorized, _unauthorized)
            layer.add_exception_handler(StarletteHTTPException, _http_error)

            @layer.middleware("http")
            async def private_errors(
                request: Request, call_next: Callable[[Request], Awaitable[Response]]
            ) -> Response:
                try:
                    return await call_next(request)
                except ApiError as error:
                    return await _tagged_error(request, error)
                except ExpressUnauthorized as error:
                    return await _unauthorized(request, error)
                except Exception:  # noqa: BLE001 - route failures use the public error envelope
                    ErrorTracking(bonds).capture_exception(
                        RuntimeError("An API request failed."),
                        {
                            "tags": {"source": "express"},
                            "request": {"method": request.method},
                        },
                    )
                    return json_response({"error": "Internal Server Error"}, 500)

        if lifecycle is not None:
            app.add_middleware(LifecycleMiddleware, provider=lifecycle)
        app.state.lifecycle = lifecycle
        app.add_middleware(SecurityHeadersMiddleware, production=secure)
        return app

    return create


def register_server_created_hook(bonds: BondRegistry, hook: ServerCreatedHook) -> None:
    """Register a one-shot hook for the listener associated with this registry."""
    bonds.bond(_SERVER_HOOKS, uuid4().hex, hook)


class ExpressASGIServer(uvicorn.Server):
    """Allow the load balancer to observe draining before closing the listener."""

    def __init__(
        self,
        config: uvicorn.Config,
        *,
        lifecycle: ProcessLifecycleProvider | None,
        flip_wait_ms: float,
        signals: tuple[signal.Signals, ...],
        exit: Callable[[int], None] | None,
    ) -> None:
        super().__init__(config)
        self._lifecycle = lifecycle
        self._flip_wait = max(0, flip_wait_ms) / 1000
        self._signals = signals if lifecycle is not None else ()
        self._exit = exit
        self._stop_task: asyncio.Task[None] | None = None
        self._report_task: asyncio.Task[None] | None = None

    async def startup(self, sockets: list[socket] | None = None) -> None:
        await super().startup(sockets)
        if self.started:
            self._report_task = asyncio.create_task(self._report_config())

    async def _report_config(self) -> None:
        try:
            report = await Secrets(self.config.app.state.bonds).build_config_report()
            log_config_report(report)
        except Exception as error:  # noqa: BLE001 - reporting cannot interrupt startup
            logger.debug(
                "Startup configuration report failed (%s)", type(error).__name__
            )

    @contextmanager
    def capture_signals(self) -> Iterator[None]:
        previous = {}
        if current_thread() is main_thread():
            previous = {
                sig: signal.signal(sig, self.handle_exit) for sig in self._signals
            }
        try:
            yield
        finally:
            for sig, callback in previous.items():
                signal.signal(sig, callback)

    def handle_exit(self, sig: int, frame: FrameType | None) -> None:
        self.request_shutdown(signal.Signals(sig).name)

    def request_shutdown(self, reason: str = "SIGTERM") -> None:
        if self._stop_task is not None:
            self.force_exit = self.should_exit = True
            self._stop_task.cancel()
            return
        if self._lifecycle is not None:
            self._lifecycle.start_draining(reason)
        self._stop_task = asyncio.create_task(self._finish_draining(reason))

    async def _finish_draining(self, reason: str) -> None:
        try:
            if self._lifecycle is not None:
                try:
                    await self._lifecycle.run_drain_hooks(reason)
                except Exception as error:  # noqa: BLE001 - the load balancer still needs the flip window
                    logger.error(
                        "Lifecycle drain hooks failed (%s).", type(error).__name__
                    )
                await asyncio.sleep(self._flip_wait)
        finally:
            self.should_exit = True

    async def serve(self, sockets: list[socket] | None = None) -> None:
        try:
            await super().serve(sockets)
        finally:
            if self._report_task is not None:
                self._report_task.cancel()
                await asyncio.gather(self._report_task, return_exceptions=True)
            if self._stop_task is not None:
                await asyncio.gather(self._stop_task, return_exceptions=True)
                if self._exit is not None:
                    self._exit(int(self.force_exit))
                elif self.force_exit:
                    raise SystemExit(1)


def _create_development_certificate(folder: Path, host: str) -> tuple[str, str]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    identity = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "localhost")])
    names = [x509.DNSName("localhost"), x509.IPAddress(ip_address("127.0.0.1"))]
    if host not in ("localhost", "127.0.0.1", "0.0.0.0", "::"):
        try:
            address = ip_address(host)
        except ValueError:
            names.append(x509.DNSName(host.encode("idna").decode("ascii")))
        else:
            names.append(x509.IPAddress(address))
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(identity)
        .issuer_name(identity)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName(names), critical=False)
        .sign(key, hashes.SHA256())
    )
    certificate_file, key_file = folder / "certificate.pem", folder / "private.pem"
    certificate_file.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    descriptor = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
    return str(certificate_file), str(key_file)


@asynccontextmanager
async def prepare_server(
    app: FastAPI,
    *,
    host: str = "127.0.0.1",
    port: int | None = None,
    https: bool | None = None,
    drain_timeout_ms: float | None = None,
    flip_wait_ms: float | None = None,
    signals: tuple[signal.Signals, ...] = (signal.SIGTERM, signal.SIGINT),
    exit: Callable[[int], None] | None = None,
) -> AsyncIterator[ExpressASGIServer]:
    """Prepare an HTTP or development HTTPS listener, then run its one-shot hooks."""
    port = (js_decimal_prefix(os.getenv("PORT", "")) or 4000) if port is None else port
    use_tls = bool(os.getenv("HTTPS")) if https is None else https
    bonds: BondRegistry = app.state.bonds
    timeout = (
        drain_timeout_ms
        if drain_timeout_ms is not None
        else resolve_lifecycle_number(bonds, "SHUTDOWN_TIMEOUT_MS", 25_000)
    )
    declaration = resolve_healthcheck_declaration(bonds)
    wait = resolve_flip_wait_ms(
        bonds, flip_wait_ms=flip_wait_ms, declaration=declaration
    )
    if app.state.lifecycle is not None and (
        warning := check_healthcheck_consistency(declaration, wait)
    ):
        logger.warning("%s", warning)
    with TemporaryDirectory(prefix="molecule-server-") as directory:
        certfile, keyfile = (
            _create_development_certificate(Path(directory), host)
            if use_tls
            else (None, None)
        )
        config = uvicorn.Config(
            app,
            host=host,
            port=port,
            access_log=False,
            lifespan="on",
            timeout_keep_alive=65,
            timeout_graceful_shutdown=ceil(max(0, timeout) / 1000),
            ssl_certfile=certfile,
            ssl_keyfile=keyfile,
            server_header=False,
        )
        server = ExpressASGIServer(
            config,
            lifecycle=app.state.lifecycle,
            flip_wait_ms=wait,
            signals=signals,
            exit=exit,
        )
        hooks = bonds.get_all(_SERVER_HOOKS)
        bonds.unbond_all(_SERVER_HOOKS)
        for hook in hooks.values():
            await _complete(hook(server))
        yield server
