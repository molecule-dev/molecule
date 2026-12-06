"""Framework-independent body parser options and application bond access."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from starlette.types import ASGIApp

from molecule_api.bond import BondRegistry

BOND_TYPE = "body-parser"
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


class BodyParser:
    """Resolve body parser factories through the active application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, parser: BodyParserProvider) -> None:
        self.bonds.bond(BOND_TYPE, parser)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> BodyParserProvider:
        return self.bonds.require(BOND_TYPE, as_type=BodyParserProvider)

    def create_json_parser(
        self, options: JsonParserOptions | None = None
    ) -> MiddlewareFactory:
        """Create a parser factory with the supplied per-route settings."""
        return self.get_provider().create_json_parser(options)
