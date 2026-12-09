"""Best-effort error reporting through the application's selected provider."""

import logging
from collections.abc import Mapping, Sequence
from typing import Literal, Protocol, TypedDict, runtime_checkable

from starlette.types import ASGIApp

from molecule_api.bond import BondRegistry

BOND_TYPE = "error-tracking"
type ErrorLevel = Literal["fatal", "error", "warning", "info", "debug"]
_logger = logging.getLogger(__name__)


class ErrorUser(TypedDict, total=False):
    id: str
    email: str
    username: str
    ipAddress: str


class ErrorRequest(TypedDict, total=False):
    method: str
    url: str
    headers: Mapping[str, str | Sequence[str]]
    query: Mapping[str, object]


class ErrorContext(TypedDict, total=False):
    tags: Mapping[str, str | int | float | bool]
    user: ErrorUser
    extra: Mapping[str, object]
    request: ErrorRequest


@runtime_checkable
class ErrorTrackingProvider(Protocol):
    def capture_exception(
        self, error: object, context: ErrorContext | None = None
    ) -> str | None: ...
    def capture_message(
        self,
        message: str,
        level: ErrorLevel = "info",
        context: ErrorContext | None = None,
    ) -> str | None: ...


@runtime_checkable
class ErrorTrackingMiddlewareProvider(Protocol):
    def wrap(self, app: ASGIApp) -> ASGIApp: ...


class ErrorTracking:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ErrorTrackingProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> ErrorTrackingProvider:
        return self.bonds.require(BOND_TYPE, as_type=ErrorTrackingProvider)

    def get_optional_provider(self) -> ErrorTrackingProvider | None:
        provider = self.bonds.get(BOND_TYPE)
        return provider if isinstance(provider, ErrorTrackingProvider) else None

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def capture_exception(
        self, error: object, context: ErrorContext | None = None
    ) -> str | None:
        try:
            if provider := self.get_optional_provider():
                return provider.capture_exception(error, context)
        except Exception as failure:  # noqa: BLE001 - reporting must not replace an application failure
            _logger.warning(
                "Error tracker could not capture an exception (%s).",
                type(failure).__name__,
            )
        return None

    def capture_message(
        self,
        message: str,
        level: ErrorLevel = "info",
        context: ErrorContext | None = None,
    ) -> str | None:
        try:
            if provider := self.get_optional_provider():
                return provider.capture_message(message, level, context)
        except Exception as failure:  # noqa: BLE001 - reporting is optional
            _logger.warning(
                "Error tracker could not capture a message (%s).",
                type(failure).__name__,
            )
        return None

    def set_user(self, user: ErrorUser | None) -> None:
        try:
            if callable(
                set_user := getattr(self.get_optional_provider(), "set_user", None)
            ):
                set_user(user)
        except Exception as failure:  # noqa: BLE001 - reporting is optional
            _logger.warning(
                "Error tracker could not set its user context (%s).",
                type(failure).__name__,
            )

    async def flush(self, timeout_ms: int | None = None) -> bool:
        try:
            if callable(flush := getattr(self.get_optional_provider(), "flush", None)):
                return bool(await flush(timeout_ms))
        except Exception as failure:  # noqa: BLE001 - reporting is optional
            _logger.warning(
                "Error tracker could not flush (%s).", type(failure).__name__
            )
            return False
        return True
