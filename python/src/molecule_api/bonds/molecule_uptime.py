"""Molecule hosted uptime probes and scheduled monitors."""

import os
from collections.abc import Mapping
from typing import NotRequired, TypedDict, cast

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.bonds.molecule_service import (
    DEFAULT_SERVICES_URL,
    MOLECULE_API_KEY_DEFINITION,
    SERVICE_ERROR_KEYS,
    MoleculeServiceError,
    validate_services_url,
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
    429: "The project exceeded its uptime request rate limit.",
    503: "The hosted uptime service is temporarily unavailable.",
}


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
        self._api_key = (
            api_key if api_key is not None else os.getenv("MOLECULE_API_KEY")
        )
        endpoint = (
            services_url
            if services_url is not None
            else os.getenv("MOLECULE_SERVICES_URL", DEFAULT_SERVICES_URL)
        )
        self._http = JsonHttpClient(
            validate_services_url(endpoint),
            timeout=timeout_ms / 1000,
            known_error_codes=SERVICE_ERROR_KEYS | {_UPSTREAM_FAILED},
            error_code_fields=("errorKey", "code"),
        )

    async def _request(
        self, path: str, body: Mapping[str, object]
    ) -> Mapping[str, object]:
        if not self._api_key:
            raise MoleculeServiceError(
                "Set MOLECULE_API_KEY to use hosted uptime.",
                401,
                "hostedServices.error.tokenInvalid",
            )
        try:
            _, response = await self._http.post(
                f"uptime/{path}", body, {"Authorization": f"Bearer {self._api_key}"}
            )
        except VendorError as error:
            status = error.status or 502
            raise MoleculeServiceError(
                _HINTS.get(
                    status, f"The hosted uptime service returned HTTP {status}."
                ),
                status,
                error.vendor_code,
                retry_after_seconds=error.retry_after_seconds,
            ) from None
        except (TypeError, ValueError, RecursionError):
            raise MoleculeServiceError(
                "The hosted uptime request could not be sent.", 502, _UPSTREAM_FAILED
            ) from None
        if not isinstance(response, Mapping):
            raise MoleculeServiceError(
                "The hosted uptime response must be an object.", 502, _UPSTREAM_FAILED
            )
        return response

    async def probe(self, spec: UptimeProbeSpec) -> UptimeProbeResult:
        result = await self._request("probe", _probe_spec(spec))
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
            spec.get("intervalSeconds"), 60, 86_400, "intervalSeconds"
        )
        payload = _probe_spec(spec)
        payload["intervalSeconds"] = interval
        for key in ("id", "alertPush", "paused"):
            if key in spec:
                payload[key] = spec[key]
        result = (await self._request("schedule", payload)).get("monitor")
        if not isinstance(result, Mapping) or not result.get("id"):
            raise MoleculeServiceError(
                "The hosted service returned no monitor.", 502, _UPSTREAM_FAILED
            )
        return cast(UptimeMonitorView, result)

    async def list_monitors(self) -> list[UptimeMonitorView]:
        result = (await self._request("monitors", {})).get("monitors")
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
        limit = _bounded_integer(limit, 1, 500, "limit")
        return cast(
            MonitorHistory,
            await self._request("history", {"monitorId": monitor_id, "limit": limit}),
        )

    async def remove_monitor(self, monitor_id: str) -> RemovedMonitor:
        if not isinstance(monitor_id, str) or not monitor_id:
            raise MoleculeServiceError('"id" is required.', 400, _INVALID_INPUT)
        return cast(RemovedMonitor, await self._request("remove", {"id": monitor_id}))
