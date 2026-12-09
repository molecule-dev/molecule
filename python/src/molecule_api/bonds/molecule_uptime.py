"""Molecule hosted uptime probes and scheduled monitors."""

from collections.abc import Mapping
from types import MappingProxyType
from typing import NotRequired, TypedDict, cast

from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)
from molecule_api.push_notifications import PushSubscription
from molecule_api.uptime import (
    UptimeProbeResult,
    UptimeProbeSpec,
    UptimeStatus,
    validate_probe_spec,
)

_INVALID_INPUT = "hostedServices.error.invalidInput"
_UPSTREAM_FAILED = "hostedServices.error.upstreamFailed"
_HINTS = {
    401: "Check MOLECULE_API_KEY and its broker or broker:uptime scope.",
    402: "The project's hosted uptime allowance is exhausted.",
    404: "This project has no monitor with that ID.",
    413: "Use a URL up to 2,048 characters and a timeout up to 30,000 milliseconds.",
    429: "The project exceeded its uptime request rate limit.",
    503: "The hosted uptime service is temporarily unavailable.",
}


MONITOR_LIMITS = MappingProxyType(
    {
        "minIntervalSeconds": 60,
        "maxIntervalSeconds": 86_400,
        "maxHistoryLimit": 500,
    }
)


class ScheduleMonitorInput(UptimeProbeSpec):
    intervalSeconds: int
    id: NotRequired[str]
    alertPush: NotRequired[PushSubscription | None]
    paused: NotRequired[bool]


class UptimeMonitorView(TypedDict):
    id: str
    url: str
    spec: UptimeProbeSpec
    intervalSeconds: int
    alerting: bool
    paused: bool
    lastStatus: UptimeStatus | None
    lastCheckedAt: str | None
    nextRunAt: str
    consecutiveFails: int
    lastAlertAt: str | None
    createdAt: str


class UptimeCheckView(TypedDict):
    checkedAt: str
    status: UptimeStatus
    latencyMs: int | None
    httpStatus: int | None
    message: str | None


class MonitorSummary(TypedDict):
    total: int
    operational: int
    degraded: int
    down: int
    uptimePercent: float | None


class MonitorHistory(TypedDict):
    monitor: UptimeMonitorView
    checks: list[UptimeCheckView]
    summary: MonitorSummary


class RemovedMonitor(TypedDict):
    removed: bool
    id: str


def _bounded_integer(value: object, minimum: int, maximum: int, name: str) -> int:
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and minimum <= value <= maximum
        and value == int(value)
    ):
        return int(value)
    raise MoleculeServiceError(
        f'"{name}" must be a whole number between {minimum} and {maximum}.',
        400,
        _INVALID_INPUT,
    )


def _probe_spec(spec: object) -> dict[str, object]:
    try:
        return dict(validate_probe_spec(spec))
    except (TypeError, ValueError) as error:
        raise MoleculeServiceError(str(error), 400, _INVALID_INPUT) from None


class MoleculeUptime:
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        timeout_ms: float = 45_000,
    ) -> None:
        self._service = HostedMoleculeClient(
            "uptime",
            api_key=api_key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys=(_UPSTREAM_FAILED,),
        )

    async def probe(self, spec: UptimeProbeSpec) -> UptimeProbeResult:
        result = await self._service.post("probe", _probe_spec(spec))
        if result.get("status") not in (
            "operational",
            "degraded",
            "down",
        ) or not isinstance(result.get("checkedAt"), str):
            raise MoleculeServiceError(
                "The hosted service returned no probe verdict.", 502, _UPSTREAM_FAILED
            )
        return cast(UptimeProbeResult, result)

    async def schedule_monitor(self, spec: ScheduleMonitorInput) -> UptimeMonitorView:
        interval = _bounded_integer(
            spec.get("intervalSeconds"),
            MONITOR_LIMITS["minIntervalSeconds"],
            MONITOR_LIMITS["maxIntervalSeconds"],
            "intervalSeconds",
        )
        payload = _probe_spec(spec)
        payload["intervalSeconds"] = interval
        for key in ("id", "alertPush", "paused"):
            if key in spec:
                payload[key] = spec[key]
        result = (await self._service.post("schedule", payload)).get("monitor")
        if not isinstance(result, Mapping) or not result.get("id"):
            raise MoleculeServiceError(
                "The hosted service returned no monitor.", 502, _UPSTREAM_FAILED
            )
        return cast(UptimeMonitorView, result)

    async def list_monitors(self) -> list[UptimeMonitorView]:
        result = (await self._service.post("monitors", {})).get("monitors")
        if result is None:
            return []
        if not isinstance(result, list):
            raise MoleculeServiceError(
                "The hosted service returned an invalid monitor list.",
                502,
                _UPSTREAM_FAILED,
            )
        return cast(list[UptimeMonitorView], result)

    async def monitor_history(
        self, monitor_id: str, limit: int = 100
    ) -> MonitorHistory:
        if not isinstance(monitor_id, str) or not monitor_id:
            raise MoleculeServiceError('"monitorId" is required.', 400, _INVALID_INPUT)
        limit = _bounded_integer(limit, 1, MONITOR_LIMITS["maxHistoryLimit"], "limit")
        return cast(
            MonitorHistory,
            await self._service.post(
                "history", {"monitorId": monitor_id, "limit": limit}
            ),
        )

    async def remove_monitor(self, monitor_id: str) -> RemovedMonitor:
        if not isinstance(monitor_id, str) or not monitor_id:
            raise MoleculeServiceError('"id" is required.', 400, _INVALID_INPUT)
        return cast(
            RemovedMonitor, await self._service.post("remove", {"id": monitor_id})
        )
