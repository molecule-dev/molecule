"""Default ASGI application composition for generated Python projects."""

import os
from collections.abc import Iterable, Mapping

from fastapi import FastAPI

from molecule_api.activity import Activity, ActivityAware
from molecule_api.activity_capture import ActivityCapture
from molecule_api.agent_run import SandboxAwareAgentRuntime
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.hono_cookies import HonoCookieParser, create_hono_cookie_parser
from molecule_api.cache import CacheAware, CacheProvider
from molecule_api.code_sandbox import CodeSandbox
from molecule_api.cookie_parser import CookieParser, CookieParsers, create_cookie_parser
from molecule_api.cors import Cors, CorsFactoryProvider, create_cors, parse_origins
from molecule_api.cors import from_environment as cors_from_environment
from molecule_api.database import Database
from molecule_api.jwt import JwtSettings, resolve_key_settings
from molecule_api.logger import LoggerAware, Logs
from molecule_api.secrets import Secrets
from molecule_api.server import SESSION_RESOURCES, USER, create_app
from molecule_api.session import AuthOptions


def session_tokens_from_environment() -> JwtSessionTokens:
    settings = resolve_key_settings(JwtSettings.from_environment())
    private_key, public_key = settings.private_key, settings.public_key
    if not private_key or not public_key:
        raise RuntimeError(
            "JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required for session routes"
        )
    return JwtSessionTokens(private_key, public_key, settings.algorithm)


def from_environment(
    database: Database,
    resources: Iterable[str],
    *,
    providers: Mapping[str, object] | None = None,
    named_providers: Mapping[str, Mapping[str, object]] | None = None,
) -> FastAPI:
    """Wire the selected provider and optional auth resources at ASGI startup."""
    selected = tuple(resources)
    registry = BondRegistry()
    registry.bond("database", database)
    registry.bond("cors", cors_from_environment())
    secrets = Secrets(registry)
    secrets.register_provider_definitions(database)
    instances = []
    for role, provider in (providers or {}).items():
        registry.bond(role, provider)
        instances.append(provider)
    for role, named in (named_providers or {}).items():
        for name, provider in named.items():
            registry.bond(role, name, provider)
            instances.append(provider)
    instances = list({id(provider): provider for provider in instances}.values())
    cors = Cors(registry)
    if cors.get_cors_factory() is None:
        middleware = registry.get("cors")
        cors.set_cors_factory(
            middleware.create_cors
            if isinstance(middleware, CorsFactoryProvider)
            else create_cors
        )
    cookie_parsers = CookieParsers(registry)
    if cookie_parsers.get_cookie_parser_factory() is None:
        parser = registry.get("cookie-parser")
        if isinstance(parser, HonoCookieParser):
            cookie_parsers.set_cookie_parser_factory(create_hono_cookie_parser)
        elif isinstance(parser, CookieParser):
            cookie_parsers.set_cookie_parser_factory(create_cookie_parser)
    capture = registry.get("activity-capture")
    if capture is not None:
        if not isinstance(capture, ActivityCapture):
            raise TypeError("The activity-capture bond must contain ActivityCapture")
        capture.setup(registry)
    for provider in instances:
        secrets.register_provider_definitions(provider)
    cache = registry.get("cache")
    if isinstance(cache, CacheProvider):
        for provider in instances:
            if isinstance(provider, CacheAware):
                provider.set_default_cache(cache)
    activity = Activity(registry)
    logs = Logs(registry)
    sandboxes = CodeSandbox(registry)
    for provider in instances:
        if isinstance(provider, ActivityAware):
            provider.set_default_activity(activity)
        if isinstance(provider, LoggerAware):
            provider.set_default_logger(logs)
        if isinstance(provider, SandboxAwareAgentRuntime):
            provider.set_default_sandbox_provider(sandboxes.require_provider)
    if set(selected) & SESSION_RESOURCES and not registry.is_bonded("jwt"):
        registry.bond("jwt", session_tokens_from_environment())
    if USER in selected and not registry.is_bonded("password"):
        registry.bond("password", BcryptPassword())
    configured = ",".join(
        os.environ.get(key, "") for key in ("APP_ORIGIN", "SITE_ORIGIN")
    )
    cookie_policy = os.environ.get("MOLECULE_ALLOW_COOKIE_SESSION")
    return create_app(
        registry,
        selected,
        auth=AuthOptions(
            scheme=os.environ.get("AUTH_SCHEME", "Bearer"),
            secure=os.environ.get("NODE_ENV") == "production",
            allow_cookie_session=None
            if cookie_policy is None
            else cookie_policy == "1",
            trusted_origins=parse_origins(configured),
        ),
        close_providers=instances,
        app_name=os.environ.get("APP_NAME", "App"),
        site_origin=(
            os.environ.get("SITE_ORIGIN") or os.environ.get("APP_ORIGIN") or ""
        )
        .split(",")[0]
        .strip(),
        oauth_origin=os.environ.get("APP_ORIGIN", "").split(",")[0].strip(),
        email_from=os.environ.get("EMAIL_FROM"),
        allow_guest_comments=os.environ.get("MOLECULE_ALLOW_GUEST_COMMENTS") == "1",
    )
