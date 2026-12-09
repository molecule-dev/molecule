"""Compose a FastAPI ASGI app from an application-scoped Molecule bond registry."""

import logging
import os
from collections.abc import Callable, Iterable, Mapping
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import UTC, datetime
from functools import partial
from importlib.resources import files
from inspect import isawaitable
from typing import Literal

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError

from molecule_api.activity import Activity, ActivityAware
from molecule_api.ai import AI
from molecule_api.ai_rag import RagBondsAware
from molecule_api.ai_text_tasks import TextTaskBondsAware
from molecule_api.ai_translation import TranslationBondsAware
from molecule_api.analytics import Analytics, AnalyticsAware
from molecule_api.analytics_middleware import (
    AnalyticsMiddlewareOptions,
    RequestAnalyticsTasks,
    create_analytics_middleware,
)
from molecule_api.billing_routes import BillingRoutesOptions, create_billing_routes
from molecule_api.body_parser import BodyParser
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_lifecycle import (
    LifecycleMiddleware,
    apply_draining_response_headers,
)
from molecule_api.bonds.database_audit import DatabaseAudit
from molecule_api.bonds.database_feature_flags import DatabaseFeatureFlags
from molecule_api.bonds.database_notifications import DatabaseNotificationCenter
from molecule_api.bonds.workflow_database import DatabaseWorkflow
from molecule_api.cache import CacheLifecycleAware
from molecule_api.config import ConfigLocaleAware
from molecule_api.cookie_parser import CookieParsers
from molecule_api.cors import Cors, CorsOptions, create_cors
from molecule_api.database import DataStore
from molecule_api.database_provider import Databases
from molecule_api.emails import EmailTransport
from molecule_api.emails_inbound import InboundEmailBondsAware
from molecule_api.encryption import Encryption
from molecule_api.entitlements import EntitlementError
from molecule_api.error_tracking import (
    ErrorRequest,
    ErrorTracking,
    ErrorTrackingMiddlewareProvider,
)
from molecule_api.http import (
    ApiError,
    ResourceOperationFailure,
    SecurityHeadersMiddleware,
    json_response,
    private_error_response,
)
from molecule_api.i18n import I18n, I18nProvider
from molecule_api.import_export import ImportExportStoreAware
from molecule_api.leaderboard import Leaderboard
from molecule_api.logger import Logs
from molecule_api.migrations import create_migrator
from molecule_api.moderation_pipeline import ModerationPipeline
from molecule_api.notification_center import NotificationCenter
from molecule_api.oauth import OAuth
from molecule_api.payments import PaymentBondsAware, Payments
from molecule_api.permissions import Permissions
from molecule_api.process_lifecycle import (
    LifecycleCheck,
    ProcessLifecycle,
    ProcessLifecycleProvider,
)
from molecule_api.project_archive import ArchiveBondsAware
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.realtime import ASGIRealtimeProvider, Realtime
from molecule_api.realtime_rooms import RealtimeRooms
from molecule_api.request_logging import (
    RequestLogOptions,
    create_request_logging_middleware,
)
from molecule_api.resources.access import OwnershipResolvers, ResourceAccessPolicies
from molecule_api.resources.activity_feed import ActivityFeed, ActivityFeedRoutes
from molecule_api.resources.addresses import Addresses, AddressRoutes
from molecule_api.resources.ai_models import AIModelRoutes
from molecule_api.resources.api_keys import ApiKeys
from molecule_api.resources.article_search import ArticleSearch
from molecule_api.resources.articles import ARTICLE_RESOURCE_TYPE, ArticleRoutes
from molecule_api.resources.bookings import BookingRoutes, Bookings
from molecule_api.resources.bookmarks import BookmarkRoutes, Bookmarks
from molecule_api.resources.carts import CartRoutes, Carts
from molecule_api.resources.comment_service import Comments
from molecule_api.resources.comments import CommentRoutes
from molecule_api.resources.conversations import ConversationRoutes, Conversations
from molecule_api.resources.courses import Courses
from molecule_api.resources.device_service import DeviceService
from molecule_api.resources.device_tokens import DeviceTokens
from molecule_api.resources.devices import DeviceRoutes, device_push_router
from molecule_api.resources.event_types import EventTypeRoutes, EventTypes
from molecule_api.resources.feature_flags import FeatureFlagRoutes, UserFeatureFlags
from molecule_api.resources.firmware import Firmware, FirmwareDevices
from molecule_api.resources.firmware_routes import (
    FirmwareRoutes,
    device_token_authorizer,
)
from molecule_api.resources.follows import FollowRoutes, Follows
from molecule_api.resources.forum_threads import ForumRoutes, ForumThreads
from molecule_api.resources.grades import GradeRoutes, Grades
from molecule_api.resources.inventory import Inventory, InventoryRoutes
from molecule_api.resources.invoices import InvoiceRoutes, Invoices
from molecule_api.resources.journal_entries import JournalEntries, JournalRoutes
from molecule_api.resources.medications import MedicationRoutes, Medications
from molecule_api.resources.meetings import MeetingRoutes, Meetings
from molecule_api.resources.messages import DirectMessageRoutes, DirectMessages
from molecule_api.resources.notification_preferences import (
    NotificationPreferenceRoutes,
    NotificationPreferences,
)
from molecule_api.resources.notifications import NotificationRoutes
from molecule_api.resources.orders import OrderRoutes, Orders
from molecule_api.resources.password_reset import UserPasswordReset
from molecule_api.resources.payment_methods import PaymentMethodRoutes, PaymentMethods
from molecule_api.resources.payment_records import PaymentPlans, PaymentRecords
from molecule_api.resources.products import ProductRoutes, Products
from molecule_api.resources.projects import ProjectRoutes, Projects
from molecule_api.resources.properties import Properties, PropertyRoutes
from molecule_api.resources.reactions import ReactionRoutes, Reactions
from molecule_api.resources.readings import ReadingRoutes, Readings
from molecule_api.resources.reputation import Reputation, ReputationRoutes
from molecule_api.resources.reviews import ReviewRoutes, Reviews
from molecule_api.resources.room_types import RoomTypeRoutes, RoomTypes
from molecule_api.resources.shares import ShareRoutes, Shares
from molecule_api.resources.status_page import StatusPage, StatusPageRoutes
from molecule_api.resources.streaks import StreakConfigRegistry, StreakRoutes, Streaks
from molecule_api.resources.subscribers import SubscriberRoutes, Subscribers
from molecule_api.resources.tags import TagOwnershipResolvers, TagRoutes, Tags
from molecule_api.resources.tasks import TaskRoutes, Tasks
from molecule_api.resources.templates import TemplateRoutes, Templates
from molecule_api.resources.threads import ThreadRoutes, Threads
from molecule_api.resources.trash import RestoreCallbacks, Trash, TrashRoutes
from molecule_api.resources.two_factor import UserTwoFactor
from molecule_api.resources.users import UserRoutes
from molecule_api.resources.version_history import VersionRoutes, Versions
from molecule_api.resources.wiki_pages import WikiPageRoutes, WikiPages
from molecule_api.resources.workspaces import WorkspaceRoutes, Workspaces
from molecule_api.search import Search
from molecule_api.security import PasswordProvider, TokenProvider
from molecule_api.session import DEFAULT_AUTH_OPTIONS, AuthOptions, Sessions
from molecule_api.two_factor import TwoFactor, TwoFactorProvider
from molecule_api.uploads import UploadLifecycleAware

logger = logging.getLogger(__name__)
USER = "@molecule/api-resource-user"
AI_MODELS = "@molecule/api-resource-ai-models"
AI_CONVERSATION = "@molecule/api-resource-ai-conversation"
DEVICE = "@molecule/api-resource-device"
ARTICLE = "@molecule/api-resource-article"
DEVICE_TOKEN = "@molecule/api-resource-device-auth-token"
API_KEY = "@molecule/api-resource-api-key"
FOLLOW = "@molecule/api-resource-follow"
REACTION = "@molecule/api-resource-reaction"
COMMENT = "@molecule/api-resource-comment"
BOOKMARK = "@molecule/api-resource-bookmark"
BOOKING = "@molecule/api-resource-booking"
FEATURE_FLAG = "@molecule/api-resource-feature-flag"
ADDRESS = "@molecule/api-resource-address"
TASK = "@molecule/api-resource-task"
TAG = "@molecule/api-resource-tag"
TEMPLATE = "@molecule/api-resource-template"
VERSION_HISTORY = "@molecule/api-resource-version-history"
TRASH = "@molecule/api-trash"
STREAK = "@molecule/api-streak"
REPUTATION = "@molecule/api-reputation"
ACTIVITY_FEED = "@molecule/api-resource-activity-feed"
STATUS_PAGE = "@molecule/api-resource-status-page"
SUBSCRIBER = "@molecule/api-resource-subscriber"
SHARE = "@molecule/api-resource-share"
WORKSPACE = "@molecule/api-resource-workspace"
THREAD = "@molecule/api-resource-thread"
FORUM_THREAD = "@molecule/api-resource-forum-thread"
WIKI_PAGE = "@molecule/api-resource-wiki-page"
JOURNAL_ENTRY = "@molecule/api-resource-journal-entry"
MESSAGE = "@molecule/api-resource-message"
REALTIME_ROOMS = "@molecule/api-realtime-rooms"
LEADERBOARD = "@molecule/api-leaderboard"
INVENTORY = "@molecule/api-resource-inventory"
INVOICE = "@molecule/api-resource-invoice"
PRODUCT = "@molecule/api-resource-product"
PROPERTY = "@molecule/api-resource-property"
ROOM_TYPE = "@molecule/api-resource-room-type"
COURSE = "@molecule/api-resource-course"
GRADE = "@molecule/api-resource-grade"
READINGS = "@molecule/api-resource-readings"
MEDICATION = "@molecule/api-resource-medication"
FIRMWARE = "@molecule/api-resource-firmware"
MEETING = "@molecule/api-resource-meeting"
CART = "@molecule/api-resource-cart"
ORDER = "@molecule/api-resource-order"
REVIEW = "@molecule/api-resource-review"
PROJECT = "@molecule/api-resource-project"
EVENT_TYPE = "@molecule/api-resource-event-type"
NOTIFICATION = "@molecule/api-resource-notification"
NOTIFICATION_PREFERENCES = "@molecule/api-notifications-preferences"
PAYMENT = "@molecule/api-resource-payment"
PAYMENT_METHOD = "@molecule/api-resource-payment-method"
SESSION_RESOURCES = {
    USER,
    AI_MODELS,
    AI_CONVERSATION,
    DEVICE,
    ARTICLE,
    FOLLOW,
    REACTION,
    COMMENT,
    BOOKMARK,
    BOOKING,
    FEATURE_FLAG,
    ADDRESS,
    TASK,
    TAG,
    TEMPLATE,
    VERSION_HISTORY,
    TRASH,
    STREAK,
    ACTIVITY_FEED,
    STATUS_PAGE,
    SUBSCRIBER,
    SHARE,
    WORKSPACE,
    THREAD,
    FORUM_THREAD,
    WIKI_PAGE,
    JOURNAL_ENTRY,
    MESSAGE,
    INVENTORY,
    INVOICE,
    PRODUCT,
    PROPERTY,
    ROOM_TYPE,
    GRADE,
    READINGS,
    MEDICATION,
    FIRMWARE,
    MEETING,
    CART,
    ORDER,
    REVIEW,
    PROJECT,
    EVENT_TYPE,
    NOTIFICATION,
    NOTIFICATION_PREFERENCES,
    PAYMENT_METHOD,
}


def health_response() -> Response:
    """Report liveness with a UTC timestamp at JavaScript Date precision."""
    timestamp = (
        datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )
    return json_response({"status": "ok", "timestamp": timestamp})


def install_error_tracking_middleware(app: FastAPI, tracker: ErrorTracking) -> None:
    provider = tracker.get_optional_provider()
    if isinstance(provider, ErrorTrackingMiddlewareProvider):
        app.add_middleware(provider.wrap)


async def lifecycle_live_response(lifecycle: ProcessLifecycleProvider) -> Response:
    report = await lifecycle.is_live()
    response = json_response(
        {
            "status": "live" if report["live"] else "not_live",
            "uptimeMs": report["uptimeMs"],
            "checks": report["checks"],
        },
        200 if report["live"] else 503,
    )
    response.headers["Cache-Control"] = "no-store"
    return response


async def lifecycle_ready_response(
    lifecycle: ProcessLifecycleProvider,
    request: Request | None = None,
    draining_response_headers: Callable[[Request], Mapping[str, str]] | None = None,
) -> Response:
    report = await lifecycle.is_ready()
    status = "ready" if report["ready"] else "not_ready"
    if report["draining"]:
        status = "draining"
    response = json_response(
        {
            "status": status,
            "state": report["state"],
            "warm": report["warm"],
            "inFlightRequests": report["inFlightRequests"],
            "checks": report["checks"],
        },
        200 if report["ready"] else 503,
    )
    response.headers["Cache-Control"] = "no-store"
    if report["draining"] and not report["ready"]:
        extra = (
            draining_response_headers(request)
            if draining_response_headers and request is not None
            else None
        )
        version = (
            request.scope.get("http_version", "1.1") if request is not None else "1.1"
        )
        response.headers.update(
            apply_draining_response_headers(lifecycle, extra, http_version=version)
        )
    return response


def create_app(
    bonds: BondRegistry,
    resources: Iterable[str] = (),
    *,
    auth: AuthOptions = DEFAULT_AUTH_OPTIONS,
    migrate: bool = True,
    close_providers: Iterable[object] = (),
    app_name: str = "App",
    site_origin: str = "",
    oauth_origin: str = "",
    email_from: str | None = None,
    allow_guest_comments: bool = False,
    portable_errors: bool = False,
    framework: str | None = None,
    use_bond_middleware: bool = True,
    lifecycle_mode: Literal["internal", "external", "disabled"] = "internal",
    draining_response_headers: Callable[[Request], Mapping[str, str]] | None = None,
) -> FastAPI:
    """Mount selected resources, manage the database lifecycle and provide health routes."""
    databases = Databases(bonds)
    database = databases.get_pool()
    app_logs = Logs(bonds)
    app_errors = ErrorTracking(bonds)
    config = bonds.get("config")
    if isinstance(config, ConfigLocaleAware):
        config.set_default_config_locale(I18n(bonds))
    for role in ("password", "rate-limit", "email", "search"):
        provider = bonds.get(role)
        if isinstance(provider, AnalyticsAware):
            provider.set_default_analytics(Analytics(bonds))
    for provider in bonds.get_all("oauth").values():
        if isinstance(provider, AnalyticsAware):
            provider.set_default_analytics(Analytics(bonds))
    email_transport = bonds.get("email")
    if isinstance(email_transport, ActivityAware):
        email_transport.set_default_activity(Activity(bonds))
    process = ProcessLifecycle(bonds)
    lifecycle = (
        process.get_provider()
        if lifecycle_mode != "disabled" and process.has_provider()
        else None
    )
    if not databases.has_store():
        databases.set_store(DataStore(database))
    store = databases.get_store()
    if not databases.has_migrator():
        databases.set_migrator(partial(create_migrator, database))
    import_export = bonds.get("import-export")
    if isinstance(import_export, ImportExportStoreAware):
        import_export.set_default_store(store)
    inbound_email = bonds.get("emails-inbound")
    if isinstance(inbound_email, InboundEmailBondsAware):
        inbound_email.set_default_inbound_email_bonds(bonds)
    archive = bonds.get("project-archive")
    if isinstance(archive, ArchiveBondsAware):
        archive.set_default_archive_bonds(bonds)
    for external_state in bonds.get_all("project-archive-external-state").values():
        if isinstance(external_state, ArchiveBondsAware):
            external_state.set_default_archive_bonds(bonds)
    for translation in (
        bonds.get("ai-translation"),
        *bonds.get_all("ai-translation").values(),
    ):
        if isinstance(translation, TranslationBondsAware):
            translation.set_default_translation_bonds(bonds)
        if isinstance(translation, AnalyticsAware):
            translation.set_default_analytics(Analytics(bonds))
    for rag in (bonds.get("ai-rag"), *bonds.get_all("ai-rag").values()):
        if isinstance(rag, RagBondsAware):
            rag.set_default_rag_bonds(bonds)
    for category in (
        "ai-agents",
        "ai-classification",
        "ai-decisions",
        "ai-speech",
        "ai-summarization",
        "ocr",
    ):
        for provider in (bonds.get(category), *bonds.get_all(category).values()):
            if isinstance(provider, TextTaskBondsAware):
                provider.set_default_text_task_bonds(bonds)
    selected = set(resources)
    unknown = (
        selected
        - SESSION_RESOURCES
        - {
            DEVICE_TOKEN,
            API_KEY,
            PAYMENT,
            REALTIME_ROOMS,
            LEADERBOARD,
            REPUTATION,
            COURSE,
        }
    )
    if unknown:
        raise ValueError(f"Unsupported Python resources: {', '.join(sorted(unknown))}")

    schemas = []
    if selected & SESSION_RESOURCES:
        schemas.append("devices.sql")
    if USER in selected:
        schemas.extend(("users.sql", "usersSecrets.sql"))
    elif selected & {PROJECT, WORKSPACE, AI_CONVERSATION}:
        schemas.append("users.sql")
    payment_records = None
    if PAYMENT in selected:
        schemas.append("payments.sql")
        if not bonds.is_bonded("paymentRecords"):
            payment_records = PaymentRecords(store, bonds)
            bonds.bond("paymentRecords", payment_records)
        if not bonds.is_bonded("plans"):
            i18n = bonds.get("i18n")
            bonds.bond(
                "plans",
                PaymentPlans(i18n=i18n if isinstance(i18n, I18nProvider) else None),
            )
    if PAYMENT_METHOD in selected:
        schemas.extend(("payment_methods.sql", "payment_method_customers.sql"))
    for provider in Payments(bonds).get_providers().values():
        if isinstance(provider, PaymentBondsAware):
            provider.set_default_payment_bonds(bonds)
    if ARTICLE in selected:
        schemas.append("articles.sql")
    if BOOKMARK in selected:
        schemas.append("bookmarks.sql")
    if FEATURE_FLAG in selected:
        schemas.append("feature_flags.sql")
    if ADDRESS in selected:
        schemas.append("addresses.sql")
    if TASK in selected:
        schemas.append("tasks.sql")
    if TAG in selected:
        schemas.append("tags.sql")
    if TEMPLATE in selected:
        schemas.append("resource-templates.sql")
    if VERSION_HISTORY in selected:
        schemas.append("versions.sql")
    if TRASH in selected:
        schemas.append("trashedItems.sql")
    if STREAK in selected:
        schemas.append("streaks.sql")
    if REPUTATION in selected:
        schemas.extend(("reputation_scores.sql", "reputation_events.sql", "badges.sql"))
    if ACTIVITY_FEED in selected:
        schemas.append("activity-feeds.sql")
    if STATUS_PAGE in selected:
        schemas.extend(
            ("services.sql", "checks.sql", "incidents.sql", "uptimeWindows.sql")
        )
    if SUBSCRIBER in selected:
        schemas.append("subscribers.sql")
    if SHARE in selected:
        schemas.extend(("resource-shares.sql", "resource-share-links.sql"))
    if WORKSPACE in selected:
        schemas.append("workspaces.sql")
    if THREAD in selected:
        schemas.append("threads.sql")
    if FORUM_THREAD in selected:
        schemas.append("forum_threads.sql")
    if WIKI_PAGE in selected:
        schemas.append("wiki_pages.sql")
    if JOURNAL_ENTRY in selected:
        schemas.append("journal_entries.sql")
    if MESSAGE in selected:
        schemas.append("messages.sql")
    inventory = Inventory(store) if INVENTORY in selected else None
    if inventory is not None:
        schemas.append("inventory.sql")
        bonds.bond("inventory", inventory)
    if INVOICE in selected:
        schemas.append("invoices.sql")
    if BOOKING in selected:
        schemas.append("bookings.sql")
    if PROPERTY in selected:
        schemas.append("properties.sql")
    if ROOM_TYPE in selected:
        schemas.append("room-types.sql")
    if COURSE in selected:
        schemas.append("courses.sql")
        bonds.bond("course", Courses(store))
    if GRADE in selected:
        schemas.append("grades.sql")
    if READINGS in selected:
        schemas.append("readings.sql")
    if MEDICATION in selected:
        schemas.append("medications.sql")
    if FIRMWARE in selected:
        schemas.append("firmware.sql")
    if MEETING in selected:
        schemas.append("meetings.sql")
    if PRODUCT in selected:
        schemas.append("products.sql")
    if CART in selected:
        schemas.extend(("carts.sql", "cart_coupons.sql"))
    orders = Orders(store, bonds) if ORDER in selected else None
    if orders is not None:
        schemas.append("orders.sql")
        bonds.bond("order", orders)
    if REVIEW in selected:
        schemas.append("reviews.sql")
    if REALTIME_ROOMS in selected:
        schemas.append("realtime_rooms.sql")
        bonds.bond("realtime-rooms", RealtimeRooms(store, bonds))
    if LEADERBOARD in selected:
        schemas.append("leaderboard_events.sql")
        bonds.bond("leaderboard", Leaderboard(store))
    if selected & {PROJECT, AI_CONVERSATION}:
        schemas.append("projects.sql")
    if PROJECT in selected:
        schemas.append("project_production_region.sql")
    if AI_CONVERSATION in selected:
        schemas.append("conversations.sql")
    if EVENT_TYPE in selected:
        schemas.append("event_types.sql")
    center = NotificationCenter(bonds)
    notification_provider = center.get_provider() if center.has_provider() else None
    if NOTIFICATION in selected or (
        isinstance(notification_provider, DatabaseNotificationCenter)
        and notification_provider.migration
    ):
        schemas.append("notifications.sql")
    if NOTIFICATION_PREFERENCES in selected:
        schemas.append("notifications_preferences.sql")
    flag_provider = bonds.get("feature-flags")
    if isinstance(flag_provider, DatabaseFeatureFlags) and flag_provider.migration:
        schemas.append(flag_provider.migration)
    audit_provider = bonds.get("audit")
    if isinstance(audit_provider, DatabaseAudit) and audit_provider.migration:
        schemas.append(audit_provider.migration)
    workflow_provider = bonds.get("workflow")
    if isinstance(workflow_provider, DatabaseWorkflow):
        workflow_provider.set_default_workflow_locale(I18n(bonds))
        schemas.append(workflow_provider.migration)
    moderation = bonds.get("ai-moderation-pipeline")
    if isinstance(moderation, ModerationPipeline):
        moderation.set_default_moderation_bonds(bonds)
        schemas.append(moderation.migration)
    if FOLLOW in selected:
        schemas.append("follows.sql")
    if REACTION in selected:
        schemas.append("reactions.sql")
    if COMMENT in selected:
        schemas.extend(("comments.sql", "comment_numbers.sql"))
    if selected & {DEVICE_TOKEN, FIRMWARE}:
        schemas.append("device_auth_tokens.sql")
        bonds.bond("device-auth-token", DeviceTokens(store))
    if API_KEY in selected:
        schemas.append("api_keys.sql")
        bonds.bond("api-key", ApiKeys(store))

    async def check_database() -> None:
        await database.query("SELECT 1")

    lifecycle_cache = bonds.get("cache")
    storage = bonds.get("uploads")
    cache_owns_lifecycle = lifecycle is not None and isinstance(
        lifecycle_cache, CacheLifecycleAware
    )
    storage_owns_shutdown = False
    if lifecycle is not None:
        lifecycle.register_readiness_check(LifecycleCheck("database", check_database))
        if isinstance(storage, UploadLifecycleAware):
            storage_owns_shutdown = storage.register_upload_lifecycle(process)
        probes = ("queue",)
        if cache_owns_lifecycle:
            lifecycle_cache.register_lifecycle(process)
        else:
            probes = ("cache", "queue")
        for name in probes:
            if callable(ping := getattr(bonds.get(name), "ping", None)):
                lifecycle.register_readiness_check(
                    LifecycleCheck(name, ping, timeout_ms=1000, critical=False)
                )

    realtime = Realtime(bonds)
    realtime_provider = realtime.get_provider() if realtime.has_provider() else None
    request_analytics = bonds.get("analytics-middleware")
    if request_analytics is not None and not isinstance(
        request_analytics, AnalyticsMiddlewareOptions
    ):
        raise TypeError(
            "The analytics-middleware bond must contain AnalyticsMiddlewareOptions"
        )
    analytics_tasks = RequestAnalyticsTasks() if request_analytics is not None else None
    managed_providers = tuple(close_providers)
    if realtime_provider is not None and all(
        provider is not realtime_provider for provider in managed_providers
    ):
        managed_providers = (*managed_providers, realtime_provider)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        async with AsyncExitStack() as stack:
            if lifecycle is not None:
                stack.push_async_callback(database.close)
            for provider in managed_providers:
                if (cache_owns_lifecycle and provider is lifecycle_cache) or (
                    storage_owns_shutdown and provider is storage
                ):
                    continue
                if callable(close := getattr(provider, "close", None)):
                    stack.push_async_callback(close_bond, close)
            if lifecycle is not None:
                stack.push_async_callback(lifecycle.run_shutdown_hooks)
            await database.open()
            if lifecycle is None:
                stack.push_async_callback(database.close)
            if migrate and schemas:
                root = files("molecule_api").joinpath("schemas")
                await database.migrate(
                    [
                        root.joinpath(name).read_text(encoding="utf-8")
                        for name in schemas
                    ]
                )
                if inventory is not None:
                    await inventory.migrate_reservation_ownership()
                if orders is not None:
                    await orders.migrate_item_positions()
            for provider in managed_providers:
                if callable(start := getattr(provider, "start_application", None)):
                    await start()
            if lifecycle is not None:
                lifecycle.mark_ready()
            if analytics_tasks is not None:
                stack.push_async_callback(analytics_tasks.drain)
            if payment_records is not None:
                stack.push_async_callback(payment_records.drain)
            try:
                yield
            finally:
                if lifecycle is not None:
                    lifecycle.start_draining()
                    await lifecycle.run_drain_hooks()

    app = FastAPI(title="Molecule API", lifespan=lifespan)
    app.state.bonds = bonds
    app.state.store = store
    app.state.databases = databases
    if isinstance(realtime_provider, ASGIRealtimeProvider):
        realtime_provider.mount(app)

    @app.middleware("http")
    async def keep_errors_private(request: Request, call_next: Callable) -> Response:
        try:
            response = await call_next(request)
        except Exception as error:  # noqa: BLE001 - sanitize every unhandled resource exception
            failure = error if isinstance(error, ResourceOperationFailure) else None
            if failure is not None and failure.__cause__ is not None:
                error = failure.__cause__
            route = getattr(request.scope.get("route"), "path", None)
            context: ErrorRequest = {"method": request.method}
            if isinstance(route, str):
                context["url"] = route
            app_errors.capture_exception(
                RuntimeError("An API request failed.") if portable_errors else error,
                {
                    "tags": {
                        "source": framework
                        or ("hono" if portable_errors else "fastapi")
                    },
                    "request": context,
                },
            )
            if app_logs.has_logger():
                try:
                    app_logs.error(
                        "Unhandled API error", {"errorType": type(error).__name__}
                    )
                except Exception as sink_error:  # noqa: BLE001 - a log sink cannot mask the response
                    logger.error(
                        "Unhandled API error (%s), bonded logger failed (%s)",
                        type(error).__name__,
                        type(sink_error).__name__,
                    )
            else:
                logger.error("Unhandled API error (%s)", type(error).__name__)
            if portable_errors:
                return json_response({"error": "Internal Server Error"}, 500)
            key, message = (
                (failure.key, str(failure))
                if failure
                else ("resource.error.internal", "Internal server error.")
            )
            if failure:
                translator = bonds.get("i18n")
                if isinstance(translator, I18nProvider):
                    try:
                        message = translator.translate(key, default=message)
                    except Exception as translation_error:  # noqa: BLE001 - preserve the safe error envelope
                        logger.debug(
                            "Resource error translation failed (%s)",
                            type(translation_error).__name__,
                        )
            response = ApiError(
                500, key, message, headers=failure.headers if failure else None
            ).response()
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    body_parser = BodyParser(bonds)
    if use_bond_middleware and body_parser.has_provider():
        body_parser.get_provider()
        app.add_middleware(body_parser.wrap)
    cors = Cors(bonds)
    if use_bond_middleware and cors.has_cors():
        app.add_middleware(cors.get_cors())
    elif use_bond_middleware and auth.trusted_origins:
        app.add_middleware(
            create_cors(CorsOptions(origins=auth.trusted_origins, methods=("*",)))
        )
    cookie_parsers = CookieParsers(bonds)
    if use_bond_middleware and cookie_parsers.has_cookie_parser():
        cookie_parsers.get_cookie_parser()
        app.add_middleware(cookie_parsers.wrap)
    request_logging = bonds.get("request-logging")
    if request_logging is not None:
        if not isinstance(request_logging, RequestLogOptions):
            raise TypeError("The request-logging bond must contain RequestLogOptions")
        app.add_middleware(
            create_request_logging_middleware(request_logging, bonds=bonds)
        )
    if request_analytics is not None:
        app.add_middleware(
            create_analytics_middleware(bonds, request_analytics, analytics_tasks)
        )
    install_error_tracking_middleware(app, app_errors)
    if lifecycle is not None and lifecycle_mode == "internal":
        app.add_middleware(LifecycleMiddleware, provider=lifecycle)

    @app.exception_handler(ApiError)
    async def resource_error(_request: Request, error: ApiError) -> Response:
        return private_error_response(error) if portable_errors else error.response()

    @app.exception_handler(EntitlementError)
    async def entitlement_error(_request: Request, error: EntitlementError) -> Response:
        return json_response(error.payload, error.status)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(
        _request: Request, _error: RequestValidationError
    ) -> Response:
        return ApiError(400, "resource.error.badRequest", "Invalid request.").response()

    @app.get("/health")
    async def health() -> Response:
        return health_response()

    async def live() -> Response:
        if lifecycle is None:
            return json_response({"status": "ok"})
        return await lifecycle_live_response(lifecycle)

    async def ready(request: Request) -> Response:
        if lifecycle is not None:
            return await lifecycle_ready_response(
                lifecycle, request, draining_response_headers
            )
        try:
            await check_database()
        except Exception as error:  # noqa: BLE001 - any failed driver round trip means unavailable
            logger.warning("Database readiness check failed (%s)", type(error).__name__)
            return json_response({"status": "unavailable"}, 503)
        return json_response({"status": "ok"})

    if lifecycle_mode != "disabled":
        app.add_api_route("/health/live", live, methods=["GET"])
        app.add_api_route("/health/ready", ready, methods=["GET"])

    billing_routes = bonds.get("billing-routes")
    if billing_routes is not None:
        if not isinstance(billing_routes, BillingRoutesOptions):
            raise TypeError("The billing-routes bond must contain BillingRoutesOptions")
        app.include_router(
            create_billing_routes(billing_routes, bonds, store), prefix="/api/billing"
        )

    if REPUTATION in selected:
        reputation = Reputation(store)
        bonds.bond("reputation", reputation)
        app.include_router(ReputationRoutes(reputation).router(), prefix="/api")

    if DEVICE in selected or bonds.is_bonded("push-notifications"):
        app.include_router(device_push_router(bonds), prefix="/api")

    if selected & SESSION_RESOURCES:
        sessions = Sessions(store, bonds.require("jwt", as_type=TokenProvider), auth)
        app.state.sessions = sessions
        device = bonds.get("device")
        device_service = (
            device
            if isinstance(device, DeviceService)
            else DeviceService(store, bonds if DEVICE in selected else BondRegistry())
        )
        if DEVICE in selected and device is None:
            bonds.bond("device", device_service)
        if AI_MODELS in selected:
            app.include_router(AIModelRoutes(bonds, sessions).router(), prefix="/api")
        if ACTIVITY_FEED in selected:
            activity_feed = ActivityFeed(store)
            bonds.bond("activity-feed", activity_feed)
            app.include_router(
                ActivityFeedRoutes(activity_feed, sessions).router(), prefix="/api"
            )
        if THREAD in selected:
            threads = Threads(store)
            bonds.bond("thread", threads)
            app.include_router(ThreadRoutes(threads, sessions).router(), prefix="/api")
        if FORUM_THREAD in selected:
            forum = ForumThreads(store)
            moderator = bonds.get("forum-moderation")
            if moderator is not None and not callable(moderator):
                raise TypeError("The forum-moderation bond must be callable")
            bonds.bond("forum-thread", forum)
            app.include_router(
                ForumRoutes(forum, sessions, I18n(bonds), moderator).router(), prefix="/api"
            )
        if WIKI_PAGE in selected:
            wiki_pages = WikiPages(store, Search(bonds))
            bonds.bond("wiki-page", wiki_pages)
            app.include_router(
                WikiPageRoutes(wiki_pages, sessions).router(), prefix="/api"
            )
        if JOURNAL_ENTRY in selected:
            journal = JournalEntries(store, Encryption(bonds))
            bonds.bond("journal-entry", journal)
            app.include_router(
                JournalRoutes(journal, sessions, bonds).router(), prefix="/api"
            )
        if MESSAGE in selected:
            messages = DirectMessages(store, realtime)
            messages.restrict_realtime(sessions)
            bonds.bond("message", messages)
            app.include_router(
                DirectMessageRoutes(messages, sessions).router(), prefix="/api"
            )
        if STATUS_PAGE in selected:
            status_page = StatusPage(store)
            bonds.bond("status-page", status_page)
            app.include_router(
                StatusPageRoutes(
                    status_page, sessions, Permissions(bonds), Analytics(bonds)
                ).router(),
                prefix="/api",
            )
        if NOTIFICATION in selected:
            app.include_router(
                NotificationRoutes(center.get_provider(), sessions).router(),
                prefix="/api",
            )
        if NOTIFICATION_PREFERENCES in selected:
            app.include_router(
                NotificationPreferenceRoutes(
                    NotificationPreferences(store), sessions
                ).router(),
                prefix="/api",
            )
        rate_limit = (
            bonds.get("rate-limit")
            if selected
            & {
                USER,
                ARTICLE,
                COMMENT,
                PAYMENT_METHOD,
                SHARE,
                SUBSCRIBER,
                WORKSPACE,
                AI_CONVERSATION,
                CART,
                FIRMWARE,
            }
            else None
        )
        if rate_limit is not None and not isinstance(rate_limit, RateLimitProvider):
            raise TypeError("The rate-limit bond must implement RateLimitProvider")
        if CART in selected:
            carts = Carts(store)
            bonds.bond("cart", carts)
            app.include_router(
                CartRoutes(carts, sessions, rate_limit).router(), prefix="/api"
            )
        if SHARE in selected:
            if not bonds.is_bonded("share-ownership"):
                bonds.bond("share-ownership", OwnershipResolvers())
            share_owners = bonds.require("share-ownership", as_type=OwnershipResolvers)
            shares = Shares(store)
            bonds.bond("share", shares)
            app.include_router(
                ShareRoutes(shares, sessions, share_owners, rate_limit).router(),
                prefix="/api",
            )
        if WORKSPACE in selected:
            workspaces = Workspaces(store)
            bonds.bond("workspace", workspaces)
            app.include_router(
                WorkspaceRoutes(workspaces, sessions, rate_limit).router(),
                prefix="/api",
            )
        if AI_CONVERSATION in selected:
            conversations = Conversations(store, Analytics(bonds))
            bonds.bond("ai-conversation", conversations)
            app.include_router(
                ConversationRoutes(
                    conversations, sessions, AI(bonds), rate_limit
                ).router(),
                prefix="/api",
            )
        if SUBSCRIBER in selected:
            subscribers = Subscribers(store)
            bonds.bond("subscriber", subscribers)
            app.include_router(
                SubscriberRoutes(
                    subscribers, sessions, Permissions(bonds), rate_limit
                ).router(),
                prefix="/api",
            )
        if PAYMENT_METHOD in selected:
            methods = PaymentMethods(store, bonds)
            bonds.bond("payment-method", methods)
            app.include_router(
                PaymentMethodRoutes(methods, sessions, rate_limit).router(),
                prefix="/api",
            )
        if USER in selected:
            passwords = bonds.require("password", as_type=PasswordProvider)
            provider = bonds.get("two-factor")
            if provider is not None and not isinstance(provider, TwoFactorProvider):
                raise TypeError("The two-factor bond must implement TwoFactorProvider")
            two_factor = (
                UserTwoFactor(store, TwoFactor(bonds), app_name)
                if provider is not None
                else None
            )
            transport = bonds.get("email")
            if transport is not None and not isinstance(transport, EmailTransport):
                raise TypeError("The email bond must implement EmailTransport")
            password_reset = (
                UserPasswordReset(
                    store,
                    passwords,
                    transport,
                    name=app_name,
                    origin=site_origin,
                    sender=email_from,
                    device_service=device_service,
                )
                if transport is not None
                else None
            )
            oauth = OAuth(bonds)
            app.include_router(
                UserRoutes(
                    store,
                    sessions,
                    passwords,
                    two_factor,
                    password_reset,
                    rate_limit,
                    oauth=oauth if oauth.has_providers() else None,
                    oauth_origin=oauth_origin,
                    payment_bonds=bonds if Payments(bonds).get_providers() else None,
                    device_service=device_service,
                ).router(),
                prefix="/api",
            )
        if DEVICE in selected:
            app.include_router(
                DeviceRoutes(store, sessions, device_service).router(), prefix="/api"
            )
        if BOOKMARK in selected:
            bookmarks = Bookmarks(store)
            bonds.bond("bookmark", bookmarks)
            app.include_router(
                BookmarkRoutes(bookmarks, sessions).router(), prefix="/api"
            )
        if FEATURE_FLAG in selected:
            flags = UserFeatureFlags(store)
            bonds.bond("feature-flag-resource", flags)
            app.include_router(
                FeatureFlagRoutes(flags, sessions).router(), prefix="/api"
            )
        if ADDRESS in selected:
            addresses = Addresses(store)
            bonds.bond("address", addresses)
            app.include_router(
                AddressRoutes(addresses, sessions).router(), prefix="/api"
            )
        if TASK in selected:
            tasks = Tasks(store)
            bonds.bond("task", tasks)
            app.include_router(TaskRoutes(tasks, sessions).router(), prefix="/api")
        if PRODUCT in selected:
            products = Products(store)
            bonds.bond("product", products)
            app.include_router(
                ProductRoutes(products, sessions, Permissions(bonds)).router(),
                prefix="/api",
            )
        if inventory is not None:
            app.include_router(
                InventoryRoutes(inventory, sessions).router(), prefix="/api"
            )
        if INVOICE in selected:
            invoices = Invoices(store)
            bonds.bond("invoice", invoices)
            app.include_router(
                InvoiceRoutes(invoices, sessions).router(), prefix="/api"
            )
        if BOOKING in selected:
            bookings = Bookings(store)
            bonds.bond("booking", bookings)
            app.include_router(
                BookingRoutes(bookings, sessions).router(), prefix="/api"
            )
        if PROPERTY in selected:
            properties = Properties(store)
            bonds.bond("property", properties)
            app.include_router(
                PropertyRoutes(properties, sessions).router(), prefix="/api"
            )
        if ROOM_TYPE in selected:
            room_types = RoomTypes(store)
            bonds.bond("room-type", room_types)
            app.include_router(
                RoomTypeRoutes(room_types, sessions, Permissions(bonds)).router(),
                prefix="/api",
            )
        if GRADE in selected:
            grades = Grades(store)
            bonds.bond("grade", grades)
            app.include_router(
                GradeRoutes(grades, sessions, Permissions(bonds)).router(),
                prefix="/api",
            )
        if READINGS in selected:
            readings = Readings(store)
            bonds.bond("readings", readings)
            app.include_router(
                ReadingRoutes(readings, sessions).router(), prefix="/api"
            )
        if MEDICATION in selected:
            medications = Medications(store)
            bonds.bond("medication", medications)
            app.include_router(
                MedicationRoutes(medications, sessions, I18n(bonds)).router(),
                prefix="/api",
            )
        if FIRMWARE in selected:
            devices = bonds.get("firmware-devices")
            if devices is not None and not isinstance(devices, FirmwareDevices):
                raise TypeError(
                    "The firmware-devices bond must implement FirmwareDevices"
                )
            realtime = Realtime(bonds)
            firmware = Firmware(
                store,
                devices=devices,
                broadcast=realtime.broadcast if realtime.has_provider() else None,
            )
            bonds.bond("firmware", firmware)
            custom_auth = bonds.get("firmware-device-auth")
            if custom_auth is not None and not callable(custom_auth):
                raise TypeError(
                    "The firmware-device-auth bond must be a device authorizer"
                )
            authorize = custom_auth or device_token_authorizer(
                firmware, bonds.require("device-auth-token", as_type=DeviceTokens)
            )
            app.include_router(
                FirmwareRoutes(firmware, sessions, authorize, rate_limit).router(),
                prefix="/api",
            )
        if MEETING in selected:
            meetings = Meetings(store)
            bonds.bond("meeting", meetings)
            app.include_router(
                MeetingRoutes(meetings, sessions, I18n(bonds)).router(), prefix="/api"
            )
        if orders is not None:
            app.include_router(OrderRoutes(orders, sessions).router(), prefix="/api")
        if REVIEW in selected:
            reviews = Reviews(store)
            bonds.bond("review", reviews)
            app.include_router(ReviewRoutes(reviews, sessions).router(), prefix="/api")
        if TAG in selected:
            if not bonds.is_bonded("tag-ownership"):
                bonds.bond("tag-ownership", TagOwnershipResolvers())
            tag_owners = bonds.require("tag-ownership", as_type=TagOwnershipResolvers)
            tags = Tags(store)
            bonds.bond("tag", tags)
            app.include_router(
                TagRoutes(tags, sessions, tag_owners, Permissions(bonds)).router(),
                prefix="/api",
            )
        if TEMPLATE in selected:
            templates = Templates(database)
            bonds.bond("template", templates)
            app.include_router(
                TemplateRoutes(templates, sessions).router(), prefix="/api"
            )
        if VERSION_HISTORY in selected:
            if not bonds.is_bonded("version-history-ownership"):
                bonds.bond("version-history-ownership", OwnershipResolvers())
            version_owners = bonds.require(
                "version-history-ownership", as_type=OwnershipResolvers
            )
            versions = Versions(store)
            bonds.bond("version-history", versions)
            app.include_router(
                VersionRoutes(versions, sessions, version_owners).router(),
                prefix="/api",
            )
        if TRASH in selected:
            if not bonds.is_bonded("trash-restore"):
                bonds.bond("trash-restore", RestoreCallbacks())
            callbacks = bonds.require("trash-restore", as_type=RestoreCallbacks)
            trash = Trash(store)
            bonds.bond("trash", trash)
            app.include_router(
                TrashRoutes(trash, sessions, callbacks).router(), prefix="/api"
            )
        if STREAK in selected:
            if not bonds.is_bonded("streak-config"):
                bonds.bond("streak-config", StreakConfigRegistry())
            streak_config = bonds.require("streak-config", as_type=StreakConfigRegistry)
            streaks = Streaks(store)
            bonds.bond("streak", streaks)
            app.include_router(
                StreakRoutes(streaks, streak_config, sessions).router(), prefix="/api"
            )
        if PROJECT in selected:
            projects = Projects(store)
            bonds.bond("project", projects)
            app.include_router(
                ProjectRoutes(projects, sessions, Analytics(bonds)).router(),
                prefix="/api",
            )
        if EVENT_TYPE in selected:
            events = EventTypes(store)
            bonds.bond("event-type", events)
            app.include_router(
                EventTypeRoutes(events, sessions, bonds).router(), prefix="/api"
            )
        access = None
        if selected & {COMMENT, REACTION}:
            if not bonds.is_bonded("resource-access"):
                bonds.bond("resource-access", ResourceAccessPolicies())
            access = bonds.require("resource-access", as_type=ResourceAccessPolicies)
        reactions = (
            Reactions(store, access)
            if access is not None and REACTION in selected
            else None
        )
        comments = (
            Comments(store, access, author_profiles=USER in selected)
            if access is not None and COMMENT in selected
            else None
        )
        if reactions is not None:
            bonds.bond("reaction", reactions)
        if comments is not None:
            bonds.bond("comment", comments)
        if ARTICLE in selected:
            search = Search(bonds)
            articles = ArticleRoutes(
                store,
                sessions,
                author_profiles=USER in selected,
                follows=FOLLOW in selected,
                reactions=reactions,
                comments=comments,
                rate_limit=rate_limit,
                search=ArticleSearch(search.get_provider())
                if search.has_provider()
                else None,
            )
            if access is not None:
                for resource_type in (ARTICLE_RESOURCE_TYPE, "articles"):
                    access.register(
                        resource_type, articles.check_parent_access, replace=False
                    )
            app.include_router(articles.router(), prefix="/api")
        if FOLLOW in selected:
            follows = Follows(store)
            bonds.bond("follow", follows)
            app.include_router(FollowRoutes(follows, sessions).router(), prefix="/api")
        if reactions is not None:
            app.include_router(
                ReactionRoutes(reactions, sessions).router(), prefix="/api"
            )
        if comments is not None:
            app.include_router(
                CommentRoutes(
                    comments, sessions, rate_limit, allow_guests=allow_guest_comments
                ).router(),
                prefix="/api",
            )
    if not portable_errors:
        app.add_middleware(
            SecurityHeadersMiddleware, production=os.getenv("NODE_ENV") == "production"
        )
    return app


async def close_bond(close: Callable) -> None:
    """Close providers with either synchronous or asynchronous cleanup methods."""
    result = close()
    if isawaitable(result):
        await result
