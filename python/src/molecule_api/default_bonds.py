"""Default Molecule providers and route composition for ASGI applications."""

import logging
import os
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass
from importlib import import_module
from pathlib import Path
from typing import Any, Literal, TypedDict

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import Response
from fastapi.routing import APIRoute
from pydantic import Field, ValidationError
from starlette.background import BackgroundTask

from molecule_api.analytics import (
    Analytics,
    AnalyticsEvent,
    AnalyticsPage,
    AnalyticsUser,
)
from molecule_api.bond import BondRegistry
from molecule_api.database import Database, DataStore, Row
from molecule_api.default_billing import (
    create_default_billing_router as create_default_billing_router,  # noqa: PLC0414
)
from molecule_api.i18n import I18nProvider
from molecule_api.js_values import js_string
from molecule_api.logger import Logs
from molecule_api.migrations import create_migrator as create_migrator  # noqa: PLC0414
from molecule_api.project import from_environment
from molecule_api.resource import (
    Endpoint,
    Handler,
    ResourceRequest,
    ResourceResponse,
    get_user_id,
)
from molecule_api.resource import (
    IdParam as IdParam,  # noqa: PLC0414
)
from molecule_api.resource import (
    get_param_id as get_param_id,  # noqa: PLC0414
)
from molecule_api.resource import (
    require_user as require_user,  # noqa: PLC0414
)
from molecule_api.resources.devices import DeviceRoutes, device_push_router
from molecule_api.resources.users import UserRoutes

_LOGGER = logging.getLogger(__name__)
_PREFIX = "@molecule/api-"


@dataclass(frozen=True)
class _Provider:
    category: str
    module: str
    factory: str
    name: str | None = None
    uses_database: bool = False

    def build(self, args: tuple[object, ...], kwargs: Mapping[str, object]) -> object:
        factory: Any = import_module(f"molecule_api.{self.module}")
        for part in self.factory.split("."):
            factory = getattr(factory, part)
        return factory(*args, **kwargs)


_PROVIDERS = {
    "activity-console": _Provider(
        "activity-sink", "bonds.console_activity", "ConsoleActivity"
    ),
    "config-env": _Provider("config", "bonds.env_config", "EnvConfig"),
    "database-d1": _Provider("database", "bonds.d1", "D1Pool"),
    "database-duckdb": _Provider("database", "bonds.duckdb", "DuckDbPool"),
    "database-motherduck": _Provider("database", "bonds.motherduck", "MotherDuckPool"),
    "database-mysql": _Provider("database", "bonds.mysql", "MySqlPool"),
    "database-postgresql": _Provider("database", "bonds.postgresql", "PostgreSQLPool"),
    "database-pglite": _Provider("database", "bonds.pglite", "PGlitePool"),
    "database-sqlite": _Provider("database", "bonds.sqlite", "SQLitePool"),
    "jwt-jsonwebtoken": _Provider("jwt", "project", "session_tokens_from_environment"),
    "jwt-webcrypto": _Provider("jwt", "bonds.webcrypto_jwt", "WebCryptoJwt"),
    "middleware-body-parser-express": _Provider(
        "body-parser", "bonds.asgi_body_parser", "AsgiBodyParser"
    ),
    "middleware-body-parser-hono": _Provider(
        "body-parser", "bonds.asgi_body_parser", "HonoBodyParser"
    ),
    "middleware-cookie-parser-express": _Provider(
        "cookie-parser", "cookie_parser", "CookieParser"
    ),
    "middleware-cookie-parser-hono": _Provider(
        "cookie-parser", "bonds.hono_cookies", "HonoCookieParser.from_environment"
    ),
    "middleware-cors-express": _Provider(
        "cors", "bonds.express_cors", "ExpressCorsBinding"
    ),
    "middleware-cors-hono": _Provider(
        "cors", "bonds.express_cors", "HonoCorsBinding.from_environment"
    ),
    "password-bcrypt": _Provider("password", "bonds.credentials", "BcryptPassword"),
    "password-scrypt": _Provider("password", "bonds.credentials", "ScryptPassword"),
    "rate-limit-redis": _Provider(
        "rate-limit", "bonds.redis_rate_limit", "RedisRateLimit.from_environment"
    ),
    "secrets-env": _Provider("secrets", "bonds.env_secrets", "EnvSecrets"),
    "two-factor-otplib": _Provider("two-factor", "bonds.totp", "Totp"),
    "emails-mailgun": _Provider("email", "bonds.mailgun_email", "MailgunEmail"),
    "emails-capture": _Provider("email", "bonds.email_capture", "EmailCapture"),
    "payments-stripe": _Provider(
        "payments", "bonds.stripe_payments", "StripePayments", name="stripe"
    ),
    "payments-capture": _Provider(
        "payments", "bonds.capture_payments", "PaymentsCapture", name="stripe"
    ),
    "search-meilisearch": _Provider(
        "search", "bonds.meilisearch", "Meilisearch.from_environment"
    ),
    "search-postgres": _Provider(
        "search", "bonds.postgresql_search", "PostgreSQLSearch", uses_database=True
    ),
    "uploads-s3": _Provider(
        "uploads", "bonds.s3_uploads", "S3Uploads.from_environment"
    ),
    "uploads-filesystem": _Provider(
        "uploads", "bonds.filesystem_uploads", "FilesystemUploads.from_environment"
    ),
    "image-sharp": _Provider("image", "bonds.sharp_image", "SharpImageProvider"),
    "permissions-custom": _Provider(
        "permissions", "bonds.custom_permissions", "CustomPermissions"
    ),
    "reporting-database": _Provider(
        "reporting", "bonds.database_reporting", "DatabaseReporting", uses_database=True
    ),
    "search-sqlite": _Provider(
        "search", "bonds.sqlite_search", "SQLiteSearch", uses_database=True
    ),
    "realtime-socketio": _Provider(
        "realtime", "bonds.socketio_realtime", "SocketIORealtime.from_environment"
    ),
    "realtime-ws": _Provider(
        "realtime", "bonds.websocket_realtime", "WebSocketRealtime.from_environment"
    ),
    "realtime-sse": _Provider(
        "realtime", "bonds.sse_realtime", "SSERealtime.from_environment"
    ),
    "cron-node-cron": _Provider("cron", "bonds.local_cron", "LocalCron"),
    "encryption-aes": _Provider("encryption", "bonds.aes_encryption", "AesEncryption"),
    "encryption-webcrypto": _Provider(
        "encryption", "bonds.webcrypto_encryption", "WebCryptoAes"
    ),
    "push-notifications-web-push": _Provider(
        "push-notifications", "bonds.web_push", "WebPush"
    ),
    "push-capture": _Provider(
        "push-notifications", "bonds.push_capture", "PushCapture"
    ),
    "import-export-csv": _Provider(
        "import-export", "bonds.csv_import_export", "CsvImportExport"
    ),
    "ai-anthropic": _Provider(
        "ai", "bonds.anthropic_ai", "AnthropicAI", name="anthropic"
    ),
    "audit-database": _Provider(
        "audit",
        "bonds.database_audit",
        "DatabaseAudit.for_application",
        uses_database=True,
    ),
    "pdf-pdfkit": _Provider("pdf", "bonds.pdfkit_pdf", "PDFKitPDF"),
    "analytics-default": _Provider("analytics", "default_bonds", "NoopAnalytics"),
    "geolocation-mapbox": _Provider(
        "geolocation", "bonds.mapbox_geolocation", "MapboxGeolocation.from_environment"
    ),
    "geolocation-google": _Provider(
        "geolocation", "bonds.google_geolocation", "GoogleGeolocation.from_environment"
    ),
    "geolocation-nominatim": _Provider(
        "geolocation", "bonds.nominatim", "Nominatim.from_environment"
    ),
    "error-tracking-sentry": _Provider(
        "error-tracking", "bonds.sentry_error_tracking", "SentryErrorTracking"
    ),
    "error-tracking-console": _Provider(
        "error-tracking", "bonds.console_error_tracking", "ConsoleErrorTracking"
    ),
    "cache-redis": _Provider(
        "cache", "bonds.redis_cache", "RedisCache.from_environment"
    ),
    "cache-memory": _Provider("cache", "bonds.memory_cache", "MemoryCache"),
    "cache-memcached": _Provider(
        "cache", "bonds.memcached_cache", "MemcachedCache.from_environment"
    ),
    "queue-memory": _Provider("queue", "bonds.memory_queue", "MemoryQueues"),
    "queue-redis": _Provider(
        "queue", "bonds.redis_queue", "RedisQueues.from_environment"
    ),
    "ai-openai": _Provider("ai", "bonds.openai_ai", "OpenAIChat", name="openai"),
    "ai-embeddings-openai": _Provider(
        "ai-embeddings", "bonds.openai_embeddings", "OpenAIEmbeddings"
    ),
    "webhook-http": _Provider("webhook", "bonds.http_webhook", "HttpWebhooks"),
    "ai-vector-store-pgvector": _Provider(
        "ai-vector-store", "bonds.pgvector_store", "PgvectorStore"
    ),
    "ai-speech-openai": _Provider(
        "ai-speech", "bonds.speech_transports", "OpenAISpeech"
    ),
    "workflow-database": _Provider(
        "workflow", "bonds.workflow_database", "DatabaseWorkflow", uses_database=True
    ),
    "http-fetch": _Provider("http-client", "bonds.native_http", "FetchHttp"),
    "notifications-webhook": _Provider(
        "notifications",
        "bonds.webhook_notifications",
        "WebhookNotifications.from_environment",
        name="webhook",
    ),
    "media-streaming-hls": _Provider(
        "media-streaming", "bonds.hls_streaming", "HLSStreaming"
    ),
    "rate-limit-memory": _Provider(
        "rate-limit", "bonds.memory_rate_limit", "MemoryRateLimit"
    ),
}
_FALLBACKS = {
    "emails-mailgun": ("emails-capture", ("MAILGUN_API_KEY", "MAILGUN_DOMAIN")),
    "search-meilisearch": ("search-postgres", ("MEILISEARCH_URL",)),
    "uploads-s3": (
        "uploads-filesystem",
        ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_S3_BUCKET"),
    ),
    "push-notifications-web-push": (
        "push-capture",
        ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"),
    ),
    "geolocation-mapbox": ("geolocation-nominatim", ("MAPBOX_ACCESS_TOKEN",)),
    "geolocation-google": ("geolocation-nominatim", ("GOOGLE_MAPS_API_KEY",)),
    "cache-redis": ("cache-memory", ("REDIS_URL",)),
    "queue-redis": ("queue-memory", ("REDIS_URL",)),
}
_ENVIRONMENT_ARGS = {
    "database-postgresql": ("DATABASE_URL", None),
    "database-sqlite": ("MOLECULE_SQLITE_PATH", "molecule.sqlite"),
}
_MODEL_DEFAULTS = {
    "ai-openai": {"default_model": ("OPENAI_TEXT_MODEL", "gpt-4o-mini")},
    "ai-embeddings-openai": {
        "default_model": ("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small")
    },
    "ai-speech-openai": {
        "default_tts_model": ("OPENAI_TTS_MODEL", "tts-1"),
        "default_stt_model": ("OPENAI_STT_MODEL", "whisper-1"),
    },
}


class NoopAnalytics:
    async def identify(self, user: AnalyticsUser) -> None:
        return None

    async def track(self, event: AnalyticsEvent) -> None:
        return None

    async def page(self, page: AnalyticsPage) -> None:
        return None


class UuidParam(IdParam):
    """Validate an RFC UUID route parameter while retaining its original text."""

    id: str = Field(
        pattern=(
            r"^(?i:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
            r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
        )
    )


class DefaultBonds:
    """Select app defaults, with explicit choices and development-only fallbacks."""

    def __init__(self, database: Database | None = None) -> None:
        self.database = database
        self._selected: dict[
            tuple[str, str | None], tuple[str, Mapping[str, object]]
        ] = {}
        self._resources: set[str] = set()

    def setup(self, package: str, **options: object) -> "DefaultBonds":
        package = package.removeprefix(_PREFIX)
        if package in {"resource-device", "resource-payment"}:
            if options:
                raise ValueError(f"{package} does not take default-bond options")
            self._resources.add(_PREFIX + package)
            return self
        if package not in _PROVIDERS:
            raise LookupError(f"Unknown Molecule default provider {package!r}")
        if (
            not options
            and os.getenv("NODE_ENV") != "production"
            and (fallback := _FALLBACKS.get(package))
        ):
            backup, keys = fallback
            missing = [
                key
                for key in keys
                if not os.getenv(key)
                and not (
                    key == "REDIS_URL"
                    and (os.getenv("REDIS_HOST") or os.getenv("REDIS_PORT"))
                )
            ]
            if missing:
                _LOGGER.info(
                    "Selecting %s for %s in development because %s is unset",
                    backup,
                    package,
                    ", ".join(missing),
                )
                package = backup
        spec = _PROVIDERS[package]
        self._selected[(spec.category, spec.name)] = (package, options)
        if spec.category == "database":
            instance = self._build(package, options)
            if not isinstance(instance, Database):
                raise TypeError("The default database factory must return a database")
            self.database = instance
        return self

    def _build(self, package: str, options: Mapping[str, object]) -> object:
        spec = _PROVIDERS[package]
        args: tuple[object, ...] = ()
        if spec.uses_database:
            args = (self.database,)
        elif package in _ENVIRONMENT_ARGS and not options:
            variable, fallback = _ENVIRONMENT_ARGS[package]
            args = (os.getenv(variable) or fallback,)
        defaults: dict[str, object] = {}
        for option, (variable, development) in _MODEL_DEFAULTS.get(package, {}).items():
            value = os.getenv(variable) or (
                development if os.getenv("NODE_ENV") != "production" else None
            )
            if value:
                defaults[option] = value
        return spec.build(args, {**defaults, **options})

    def app(
        self,
        resources: Iterable[str] = (),
        *,
        providers: Mapping[str, object] | None = None,
        named_providers: Mapping[str, Mapping[str, object]] | None = None,
    ) -> FastAPI:
        if self.database is None:
            raise LookupError("Set up a database before creating the default ASGI app")
        single: dict[str, object] = {}
        named: dict[str, dict[str, object]] = {}
        overrides = providers or {}
        named_overrides = named_providers or {}
        for (category, name), (package, options) in self._selected.items():
            if category == "database" or (name is None and category in overrides):
                continue
            if name is None:
                single[category] = self._build(package, options)
            elif name not in named_overrides.get(category, {}):
                named.setdefault(category, {})[name] = self._build(package, options)
        single.update(overrides)
        for category, choices in named_overrides.items():
            named.setdefault(category, {}).update(choices)
        if "ai" in named and "ai" not in single:
            single["ai"] = next(iter(named["ai"].values()))
        return from_environment(
            self.database,
            {*resources, *self._resources},
            providers=single,
            named_providers=named,
        )

    def create_migrator_pglite(
        self, directory: str | Path, *extra_directories: str | Path
    ) -> Callable[[], Awaitable[None]]:
        """Migrate the same PGlite database the assembled app will use."""
        database = self.database
        if database is None or getattr(database, "provider", None) != "pglite":
            raise LookupError("Set up the PGlite database before creating its migrator")
        return create_migrator(database, directory, *extra_directories)


class _Authorized(TypedDict):
    ok: Literal[True]
    row: Row


class _NotFound(TypedDict):
    ok: Literal[False]
    status: Literal[404]


type AuthzResult = _Authorized | _NotFound


async def require_ownership(
    store: DataStore, table: str, resource_id: str, user_id: str
) -> AuthzResult:
    row = await store.find_by_id(table, resource_id)
    if (
        row is not None
        and row.get("owner_id") is not None
        and js_string(row["owner_id"]) == js_string(user_id)
    ):
        return {"ok": True, "row": row}
    return {"ok": False, "status": 404}


async def require_user_ownership(
    store: DataStore, table: str, resource_id: str, user_id: str
) -> AuthzResult:
    row = await store.find_by_id(table, resource_id)
    if (
        row is not None
        and row.get("user_id") is not None
        and js_string(row["user_id"]) == js_string(user_id)
    ):
        return {"ok": True, "row": row}
    return {"ok": False, "status": 404}


def require_auth(handler: Handler, *, i18n: I18nProvider | None = None) -> Handler:
    def authorized(
        request: ResourceRequest,
    ) -> ResourceResponse | Awaitable[ResourceResponse | None] | None:
        if get_user_id(request):
            return handler(request)
        message = (
            i18n.translate("auth.unauthorized", default="Unauthorized")
            if i18n
            else "Unauthorized"
        )
        return ResourceResponse(401, {"error": message})

    return authorized


def validation_error(
    error: object, *, i18n: I18nProvider | None = None
) -> ResourceResponse:
    issues = (
        error.errors(include_input=False, include_context=False, include_url=False)
        if isinstance(error, ValidationError)
        else error
    )
    message = (
        i18n.translate("validation.failed", default="Validation failed")
        if i18n
        else "Validation failed"
    )
    return ResourceResponse(400, {"error": message, "issues": issues})


def internal_error(
    error: BaseException | None = None, *, i18n: I18nProvider | None = None
) -> ResourceResponse:
    _LOGGER.error(
        "Default ASGI handler failed (%s)",
        type(error).__name__ if error else "missing cause",
    )
    message = (
        i18n.translate("errors.internalServer", default="Internal server error")
        if i18n
        else "Internal server error"
    )
    return ResourceResponse(500, {"error": message})


_USER_ROUTES = {
    "auth": ("/users", "/users/log-in", "/users/logout", "/users/forgot-password"),
    "oauth": ("/users/oauth/{provider}", "/users/log-in/oauth"),
    "reset-password": ("/users/reset-password",),
    "crud": ("/users/me", "/users/{id}"),
    "security": ("/users/{id}/password", "/users/{id}/verify-two-factor"),
    "billing": ("/users/{id}/plan", "/users/payment-notification/{provider}"),
    "verify-payment": ("/users/{id}/verify-payment/{provider}",),
}


def mount_default_device_routes(
    router: APIRouter, device: DeviceRoutes, *, bonds: BondRegistry | None = None
) -> None:
    router.include_router(
        device_push_router(bonds if bonds is not None else BondRegistry())
    )
    router.include_router(device.router())


def mount_default_user_routes(
    router: APIRouter, user: UserRoutes, *groups: str
) -> None:
    """Mount selected default user route groups with their original handlers and guards."""
    if not groups:
        router.include_router(user.router())
        return
    selected = dict.fromkeys(path for group in groups for path in _USER_ROUTES[group])
    source = user.router()
    source.routes[:] = [
        route
        for path in selected
        for route in source.routes
        if isinstance(route, APIRoute) and route.path == path
    ]
    router.include_router(source)


def track_auth_event(
    event_name: str, endpoint: Endpoint, bonds: BondRegistry
) -> Endpoint:
    analytics = Analytics(bonds)
    logs = Logs(bonds)

    async def tracked(request: Request) -> Response:
        response = await endpoint(request)
        code = response.status_code
        if 200 <= code < 400:
            previous = response.background

            async def record() -> None:
                if previous:
                    await previous()
                if analytics.has_provider():
                    try:
                        properties = {
                            "method": request.method,
                            "userId": request.path_params.get("id"),
                        }
                        await analytics.track(
                            {"name": event_name, "properties": properties}
                        )
                    except Exception as error:  # noqa: BLE001 - analytics never invalidates a success response
                        analytics.track_bond_failure(
                            "analytics", "track_auth_event", error
                        )
                logs.info(f"[auth] {event_name} method={request.method} status={code}")

            response.background = BackgroundTask(record)
        elif 400 <= code < 500:
            logs.warn(  # noqa: G010 - Molecule logger's public method
                f"[auth] {event_name} failed method={request.method} status={code}"
            )
        return response

    return tracked
