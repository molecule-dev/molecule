"""Application-scoped analytics with optional provider operations."""

import asyncio
from collections.abc import Mapping
from datetime import UTC, datetime
from time import monotonic
from typing import Protocol, Required, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18nProvider

BOND_TYPE = "analytics"
_FAILURES_KEY = "analytics-failure-telemetry"


def analytics_time(at: datetime | None = None) -> str:
    timestamp = at or datetime.now(UTC)
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=UTC)
    return (
        timestamp.astimezone(UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


class AnalyticsUser(TypedDict, total=False):
    userId: Required[str]
    email: str
    name: str
    traits: Mapping[str, object]


class AnalyticsEvent(TypedDict, total=False):
    name: Required[str]
    properties: Mapping[str, object]
    timestamp: datetime
    userId: str
    anonymousId: str


class AnalyticsPage(TypedDict, total=False):
    userId: str
    anonymousId: str
    name: str
    category: str
    url: str
    path: str
    referrer: str
    properties: Mapping[str, object]


@runtime_checkable
class AnalyticsProvider(Protocol):
    async def identify(self, user: AnalyticsUser) -> None: ...
    async def track(self, event: AnalyticsEvent) -> None: ...
    async def page(self, page: AnalyticsPage) -> None: ...


@runtime_checkable
class AnalyticsAware(Protocol):
    def set_default_analytics(self, analytics: "Analytics") -> None: ...


class _NoopAnalytics:
    async def identify(self, user: AnalyticsUser) -> None:
        pass

    async def track(self, event: AnalyticsEvent) -> None:
        pass

    async def page(self, page: AnalyticsPage) -> None:
        pass

    async def group(
        self, group_id: str, traits: Mapping[str, object] | None = None
    ) -> None:
        pass


_NOOP_ANALYTICS = _NoopAnalytics()


class _BondFailures:
    def __init__(self) -> None:
        self.recent: dict[tuple[str, ...], float] = {}
        self.tasks: set[asyncio.Task[None]] = set()

    def emit(
        self, provider: AnalyticsProvider, properties: Mapping[str, object]
    ) -> None:
        signature = tuple(
            str(properties[key]) for key in ("bond", "operation", "errorName")
        )
        loop = asyncio.get_running_loop()
        now = monotonic()
        if now - self.recent.get(signature, float("-inf")) < 30:
            return
        if len(self.recent) >= 5000:
            self.recent = {key: at for key, at in self.recent.items() if now - at < 30}
            if len(self.recent) >= 5000:
                self.recent.pop(next(iter(self.recent)))
        self.recent[signature] = now

        async def send() -> None:
            try:
                await provider.track({"name": "bond.failure", "properties": properties})
            except Exception:  # noqa: BLE001 - analytics cannot interrupt the failed operation
                return

        task = loop.create_task(send())
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)


class Analytics:
    """Use the app's active provider and propagate failures to direct callers."""

    def __init__(self, bonds: BondRegistry, *, optional: bool = False) -> None:
        self.bonds = bonds
        self._optional = optional

    def set_provider(self, provider: AnalyticsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> AnalyticsProvider:
        try:
            return self.bonds.require(BOND_TYPE, as_type=AnalyticsProvider)
        except LookupError as error:
            if self._optional:
                return _NOOP_ANALYTICS
            raise LookupError(
                self._text(
                    "analytics.error.noProvider",
                    "Analytics provider not configured. Call setProvider() first.",
                )
            ) from error

    def _text(self, key: str, default: str) -> str:
        provider = self.bonds.get("i18n")
        return (
            provider.translate(key, default=default)
            if isinstance(provider, I18nProvider)
            else default
        )

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def identify(self, user: AnalyticsUser) -> None:
        await self.get_provider().identify(user)

    async def track(self, event: AnalyticsEvent) -> None:
        await self.get_provider().track(event)

    async def page(self, page: AnalyticsPage) -> None:
        await self.get_provider().page(page)

    async def group(
        self, group_id: str, traits: Mapping[str, object] | None = None
    ) -> None:
        if not callable(group := getattr(self.get_provider(), "group", None)):
            raise NotImplementedError(
                self._text(
                    "analytics.error.noGroupSupport",
                    "Analytics provider does not support group().",
                )
            )
        await group(group_id, traits)

    async def reset(self) -> None:
        if callable(reset := getattr(self.get_provider(), "reset", None)):
            await reset()

    async def flush(self) -> None:
        if callable(flush := getattr(self.get_provider(), "flush", None)):
            await flush()

    def track_bond_failure(
        self,
        bond: str,
        operation: str,
        error: BaseException | None = None,
        *,
        detail: str = "",
        public_message: str = "",
    ) -> None:
        """Report a throttled event using only explicitly public diagnostic text."""
        if not self.has_provider():
            return
        try:
            provider = self.get_provider()
            failures = self.bonds.get(_FAILURES_KEY)
            if not isinstance(failures, _BondFailures):
                failures = _BondFailures()
                self.bonds.bond(_FAILURES_KEY, failures)
            properties = {
                "bond": bond,
                "operation": operation,
                "errorName": type(error).__name__ if error is not None else "unknown",
            }
            if detail:
                properties["detail"] = detail[:500]
            if public_message:
                properties["message"] = public_message[:500]
            failures.emit(provider, properties)
        except Exception:  # noqa: BLE001 - failure telemetry is best-effort
            return

    def reset_bond_failure_throttle(self) -> None:
        """Forget this application's recorded failure signatures."""
        failures = self.bonds.get(_FAILURES_KEY)
        if isinstance(failures, _BondFailures):
            failures.recent.clear()
