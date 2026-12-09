"""Framework-independent body parser options and application bond access."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol, cast, runtime_checkable

from starlette.types import ASGIApp, Receive, Scope, Send

from molecule_api.bond import BondRegistry

BOND_TYPE = "body-parser"
_JSON_FACTORY = "body-parser:json-factory"
type MiddlewareFactory = Callable[[ASGIApp], ASGIApp]


@dataclass(frozen=True)
class JsonParserOptions:
    """Set the JSON payload cap, accepted MIME types, and root-value rules."""

    limit: int | str = "100kb"
    strict: bool = True
    types: tuple[str, ...] = ("application/json",)


@runtime_checkable
class BodyParserProvider(Protocol):
    """Parser implementation with default and route-specific JSON factories."""

    def wrap(self, app: ASGIApp) -> ASGIApp: ...
    def create_json_parser(
        self, options: JsonParserOptions | None = None
    ) -> MiddlewareFactory: ...


type JsonParserFactory = Callable[[JsonParserOptions | None], MiddlewareFactory]


class BodyParser:
    """Resolve body parser factories through the active application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, parser: BodyParserProvider) -> None:
        self.bonds.bond(BOND_TYPE, parser)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> BodyParserProvider:
        provider = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, BodyParserProvider):
            raise TypeError("The body-parser bond must implement BodyParserProvider")
        return provider

    def wrap(self, app: ASGIApp) -> ASGIApp:
        current_provider = self.get_provider()
        middleware = current_provider.wrap(app)

        async def dispatch(scope: Scope, receive: Receive, send: Send) -> None:
            nonlocal current_provider, middleware
            provider = self.get_provider()
            if provider is not current_provider:
                current_provider, middleware = provider, provider.wrap(app)
            await middleware(scope, receive, send)

        return dispatch

    def set_json_parser_factory(self, factory: JsonParserFactory) -> None:
        self.bonds.bond(_JSON_FACTORY, factory)

    def get_json_parser_factory(self) -> JsonParserFactory | None:
        factory = self.bonds.get(_JSON_FACTORY)
        if factory is None:
            return (
                self.get_provider().create_json_parser if self.has_provider() else None
            )
        if not callable(factory):
            raise TypeError("The JSON parser factory must be callable")
        return cast(JsonParserFactory, factory)

    def create_json_parser(
        self, options: JsonParserOptions | None = None
    ) -> MiddlewareFactory:
        """Create a parser factory with the supplied per-route settings."""
        factory = self.get_json_parser_factory()
        if factory is None:
            raise LookupError("No JSON parser factory has been bonded")
        return factory(options)
