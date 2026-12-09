"""Run health checks concurrently and report meaningful status transitions."""

import asyncio
import logging
from copy import deepcopy
from datetime import UTC, datetime
from time import perf_counter
from typing import Literal

from molecule_api.i18n import I18n
from molecule_api.logger import Logs
from molecule_api.monitoring import (
    CheckEntry,
    CheckResult,
    CheckStatus,
    HealthCheck,
    SystemHealth,
    elapsed_ms,
)

_logger = logging.getLogger(__name__)
_RANK: dict[CheckStatus, int] = {"operational": 0, "degraded": 1, "down": 2}


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class DefaultMonitoring:
    def __init__(self, *, check_timeout_ms: int = 10_000) -> None:
        self._checks: dict[str, HealthCheck] = {}
        self._latest: SystemHealth | None = None
        self._timeout = max(check_timeout_ms, 0)
        self._logs: Logs | None = None
        self._locale: I18n | None = None

    def set_default_logger(self, logger: Logs) -> None:
        self._logs = logger
        self._locale = I18n(logger.bonds)

    def _log(self, level: Literal["debug", "info", "warn"], message: str) -> None:
        if self._logs is not None and self._logs.has_logger():
            getattr(self._logs, level)(message)
        else:
            getattr(_logger, "warning" if level == "warn" else level)(message)

    def register(self, check: HealthCheck) -> None:
        self._checks[check.name] = check

    def deregister(self, name: str) -> bool:
        return self._checks.pop(name, None) is not None

    def get_registered_checks(self) -> list[str]:
        return list(self._checks)

    def get_latest(self) -> SystemHealth | None:
        return deepcopy(self._latest)

    async def _run(self, check: HealthCheck) -> CheckEntry:
        checked_at = _now()
        started = perf_counter()
        result: CheckResult
        try:
            async with asyncio.timeout(self._timeout / 1000):
                result = await check.check()
            if result.get("status") not in _RANK:
                result = {
                    "status": "down",
                    "message": "Check returned an unknown status.",
                }
        except TimeoutError:
            message = f"Check timed out after {self._timeout}ms."
            if self._locale is not None:
                message = self._locale.translate(
                    "monitoring.check.timedOut",
                    {"timeoutMs": self._timeout},
                    default="Check timed out after {{timeoutMs}}ms.",
                )
            result = {
                "status": "down",
                "message": message,
            }
        except Exception as error:  # noqa: BLE001 - custom health checks can raise arbitrary exceptions
            result = {
                "status": "down",
                "message": f"Check failed ({type(error).__name__}).",
            }
        return {
            **result,
            "name": check.name,
            "category": check.category,
            "checkedAt": checked_at,
            "latencyMs": result.get("latencyMs", elapsed_ms(started)),
        }

    async def run_all(self) -> SystemHealth:
        timestamp = _now()
        entries = await asyncio.gather(
            *(self._run(check) for check in self._checks.values())
        )
        previous = self._latest["checks"] if self._latest is not None else {}
        checks = {entry["name"]: entry for entry in entries}
        status = max(
            (entry["status"] for entry in entries),
            default="operational",
            key=_RANK.__getitem__,
        )
        self._latest = {"status": status, "checks": checks, "timestamp": timestamp}
        for name, result in checks.items():
            prior = previous.get(name)
            transitioned = prior is None or prior["status"] != result["status"]
            if result["status"] != "operational":
                self._log(
                    "warn" if transitioned else "debug",
                    f"Health check '{name}' is {result['status']}.",
                )
            elif transitioned and prior is not None:
                self._log(
                    "info", f"Health check '{name}' recovered from {prior['status']}."
                )
        self._log(
            "debug",
            f"Health checks completed with status {status} ({len(checks)} checks).",
        )
        return deepcopy(self._latest)
