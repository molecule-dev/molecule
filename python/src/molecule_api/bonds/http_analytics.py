"""Send optional first-party analytics to a configured JSON endpoint."""

import os
from collections.abc import Callable, Mapping

import httpx

from molecule_api.analytics import (
    AnalyticsEvent,
    AnalyticsPage,
    AnalyticsUser,
    analytics_time,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.bonds.structured_logging import safe_value
from molecule_api.secrets import SecretDefinition


class HttpAnalytics:
    secret_definitions = (
        SecretDefinition(
            "MOLECULE_ANALYTICS_URL",
            "First-party analytics receiver URL.",
            required=False,
        ),
    )

    def __init__(
        self,
        url: str | None = None,
        *,
        source: str = "unknown",
        on_error: Callable[[Exception], None] | None = None,
        timeout_ms: int = 5000,
    ) -> None:
        self._url = os.environ.get("MOLECULE_ANALYTICS_URL") if url is None else url
        self._source = source
        self._on_error = on_error
        self._http = PrivateEndpoint(max(1, timeout_ms) / 1000)

    async def _send(self, kind: str, event: Mapping[str, object]) -> None:
        if not self._url:
            return
        try:
            body = encode_payload(
                {
                    "kind": kind,
                    "source": self._source,
                    "sentAt": analytics_time(),
                    "event": safe_value(event),
                }
            )
            response = await self._http.post(self._url, body, read_body=False)
            if response.is_success:
                return
            failure = RuntimeError(
                f"Analytics endpoint responded with HTTP {response.status_code}."
            )
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            ValueError,
            TypeError,
            TimeoutError,
        ) as error:
            failure = RuntimeError(
                f"Analytics endpoint request failed ({type(error).__name__})."
            )
        if self._on_error is not None:
            try:
                self._on_error(failure)
            except Exception:  # noqa: BLE001 - analytics and its observer are best-effort
                return

    async def identify(self, user: AnalyticsUser) -> None:
        await self._send("identify", user)

    async def track(self, event: AnalyticsEvent) -> None:
        payload = dict(event)
        if at := event.get("timestamp"):
            payload["timestamp"] = analytics_time(at)
        await self._send("track", payload)

    async def page(self, page: AnalyticsPage) -> None:
        await self._send("page", page)

    async def group(
        self, group_id: str, traits: Mapping[str, object] | None = None
    ) -> None:
        payload: dict[str, object] = {"groupId": group_id}
        if traits is not None:
            payload["traits"] = traits
        await self._send("group", payload)

    async def close(self) -> None:
        await self._http.close()
