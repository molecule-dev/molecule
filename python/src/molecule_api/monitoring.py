"""Portable monitoring providers and database, cache, HTTP, and bond probes."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from time import perf_counter
from typing import Literal, Protocol, Required, TypedDict, runtime_checkable
from uuid import uuid4

import httpx

from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.cache import CacheOptions, CacheProvider
from molecule_api.i18n import I18n

BOND_TYPE = "monitoring"
type CheckStatus = Literal["operational", "degraded", "down"]


class CheckResult(TypedDict, total=False):
    status: Required[CheckStatus]
    latencyMs: int
    message: str


@dataclass(frozen=True)
class HealthCheck:
    name: str
    category: str
    check: Callable[[], Awaitable[CheckResult]]


class CheckEntry(CheckResult):
    name: str
    category: str
    checkedAt: str


class SystemHealth(TypedDict):
    status: CheckStatus
    checks: dict[str, CheckEntry]
    timestamp: str


@runtime_checkable
class MonitoringProvider(Protocol):
    def register(self, check: HealthCheck) -> None: ...
    def deregister(self, name: str) -> bool: ...
    async def run_all(self) -> SystemHealth: ...
    def get_latest(self) -> SystemHealth | None: ...
    def get_registered_checks(self) -> list[str]: ...


class Monitoring:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds
        self.bonds.expect_bond(BOND_TYPE)

    def set_provider(self, provider: MonitoringProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> MonitoringProvider:
        try:
            return self.bonds.require(BOND_TYPE, as_type=MonitoringProvider)
        except LookupError as error:
            message = I18n(self.bonds).translate(
                "monitoring.error.noProvider",
                default="Monitoring provider not configured. Call setProvider() first.",
            )
            raise LookupError(message) from error

    def get_optional_provider(self) -> MonitoringProvider | None:
        provider = self.bonds.get(BOND_TYPE)
        return provider if isinstance(provider, MonitoringProvider) else None

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def run_all(self) -> SystemHealth:
        return await self.get_provider().run_all()

    def get_latest(self) -> SystemHealth | None:
        return self.get_provider().get_latest()


def elapsed_ms(started: float) -> int:
    return int((perf_counter() - started) * 1000)


def create_database_check(
    bonds: BondRegistry, name: str = "database", category: str = "infrastructure"
) -> HealthCheck:
    locale = I18n(bonds)

    async def check() -> CheckResult:
        provider = bonds.get("database")
        if provider is None:
            return {
                "status": "down",
                "message": locale.translate(
                    "monitoring.check.database.notBonded",
                    default="Database bond not configured.",
                ),
            }
        if not callable(query := getattr(provider, "query", None)):
            return {
                "status": "down",
                "message": locale.translate(
                    "monitoring.check.database.poolUnavailable",
                    default="Database pool unavailable.",
                ),
            }
        started = perf_counter()
        try:
            await query("SELECT 1")
        except Exception as error:  # noqa: BLE001 - drivers use vendor-specific exception types
            return {
                "status": "down",
                "latencyMs": elapsed_ms(started),
                "message": f"Database probe failed ({type(error).__name__}).",
            }
        return {"status": "operational", "latencyMs": elapsed_ms(started)}

    return HealthCheck(name, category, check)


def create_cache_check(
    bonds: BondRegistry, name: str = "cache", category: str = "infrastructure"
) -> HealthCheck:
    locale = I18n(bonds)

    async def check() -> CheckResult:
        provider = bonds.get("cache")
        if provider is None:
            return {
                "status": "down",
                "message": locale.translate(
                    "monitoring.check.cache.notBonded",
                    default="Cache bond not configured.",
                ),
            }
        if not isinstance(provider, CacheProvider):
            return {
                "status": "down",
                "message": locale.translate(
                    "monitoring.check.cache.providerUnavailable",
                    default="Cache provider unavailable.",
                ),
            }
        key = f"__molecule_health_check__:{uuid4().hex}"
        started = perf_counter()
        try:
            await provider.set(key, 1, CacheOptions(ttl=5))
            try:
                value = await provider.get(key)
            finally:
                await provider.delete(key)
            if value != 1:
                return {
                    "status": "down",
                    "latencyMs": elapsed_ms(started),
                    "message": "Cache read-back did not match the probe value.",
                }
        except Exception as error:  # noqa: BLE001 - health checks handle transport failures as data
            return {
                "status": "down",
                "latencyMs": elapsed_ms(started),
                "message": f"Cache probe failed ({type(error).__name__}).",
            }
        return {"status": "operational", "latencyMs": elapsed_ms(started)}

    return HealthCheck(name, category, check)


def create_http_check(
    url: str,
    *,
    name: str | None = None,
    category: str = "external",
    timeout_ms: int = 5000,
    expected_status: int | None = None,
    degraded_threshold_ms: int | None = None,
    bonds: BondRegistry | None = None,
) -> HealthCheck:
    try:
        endpoint = httpx.URL(url)
    except httpx.InvalidURL:
        raise ValueError(
            "An HTTP health check requires an absolute HTTP or HTTPS URL."
        ) from None
    if endpoint.scheme not in {"http", "https"} or not endpoint.host:
        raise ValueError("An HTTP health check requires an absolute HTTP or HTTPS URL.")
    locale = I18n(bonds if bonds is not None else BondRegistry())
    origin = endpoint.scheme, endpoint.host, endpoint.port

    async def probe(transport: PrivateEndpoint) -> httpx.Response:
        current = endpoint
        for _ in range(21):
            response = await transport.get(str(current), read_body=False)
            if (
                response.status_code == expected_status
                or not response.has_redirect_location
            ):
                return response
            redirect = current.join(response.headers["location"])
            if (
                redirect.scheme,
                redirect.host,
                redirect.port,
            ) != origin or redirect.userinfo:
                # A probe can only contact the origin the application configured.
                return response
            current = redirect
        raise httpx.TooManyRedirects(
            "The HTTP health probe exceeded its redirect limit"
        )

    async def check() -> CheckResult:
        timeout = max(1, timeout_ms) / 1000
        transport = PrivateEndpoint(timeout)
        started = perf_counter()
        try:
            async with asyncio.timeout(timeout):
                response = await probe(transport)
        except (TimeoutError, httpx.TimeoutException):
            return {
                "status": "down",
                "latencyMs": elapsed_ms(started),
                "message": locale.translate(
                    "monitoring.check.http.timeout", default="Request timed out."
                ),
            }
        except (httpx.HTTPError, httpx.InvalidURL, ValueError) as error:
            return {
                "status": "down",
                "latencyMs": elapsed_ms(started),
                "message": f"HTTP health probe failed ({type(error).__name__}).",
            }
        finally:
            await transport.close()
        latency = elapsed_ms(started)
        accepted = (
            response.is_success
            if expected_status is None
            else response.status_code == expected_status
        )
        if not accepted:
            return {
                "status": "down",
                "latencyMs": latency,
                "message": locale.translate(
                    "monitoring.check.http.badStatus",
                    {"status": response.status_code},
                    default="HTTP {{status}} response.",
                ),
            }
        if degraded_threshold_ms and latency > degraded_threshold_ms:
            return {
                "status": "degraded",
                "latencyMs": latency,
                "message": locale.translate(
                    "monitoring.check.http.degraded",
                    {"latencyMs": latency, "thresholdMs": degraded_threshold_ms},
                    default="Response time {{latencyMs}}ms exceeded threshold {{thresholdMs}}ms.",
                ),
            }
        return {"status": "operational", "latencyMs": latency}

    return HealthCheck(name if name is not None else endpoint.host, category, check)


def create_bond_check(
    bonds: BondRegistry,
    bond_type: str,
    name: str | None = None,
    category: str = "bonds",
) -> HealthCheck:
    locale = I18n(bonds)

    async def check() -> CheckResult:
        if bonds.is_bonded(bond_type):
            return {"status": "operational"}
        return {
            "status": "down",
            "message": locale.translate(
                "monitoring.check.bond.notBonded",
                {"bondType": bond_type},
                default="Bond '{{bondType}}' is not registered.",
            ),
        }

    return HealthCheck(
        name if name is not None else f"bond:{bond_type}", category, check
    )


def create_custom_check(
    name: str, check: Callable[[], Awaitable[CheckResult]], category: str = "custom"
) -> HealthCheck:
    return HealthCheck(name, category, check)
