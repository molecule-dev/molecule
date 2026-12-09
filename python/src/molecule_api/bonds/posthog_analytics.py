"""Send PostHog analytics through a bounded asynchronous batch queue."""

import asyncio
import logging
import os
from collections import deque
from collections.abc import Mapping
from datetime import datetime
from threading import Lock
from typing import TYPE_CHECKING
from uuid import uuid4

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

if TYPE_CHECKING:
    from posthog import Posthog

_logger = logging.getLogger(__name__)


def _identity(event: AnalyticsEvent | AnalyticsPage) -> str:
    for key in ("userId", "anonymousId"):
        identity = event.get(key)
        if identity is not None:
            return identity
    return "anonymous"


class _DeliveryError(RuntimeError):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status

    @property
    def retryable(self) -> bool:
        return self.status is None or self.status in (408, 429) or self.status >= 500


class PostHogAnalytics:
    secret_definitions = (
        SecretDefinition(
            "POSTHOG_API_KEY",
            "PostHog project API key — Copy the Project API key from PostHog → Project settings.",
            help_url="https://app.posthog.com/settings/project",
            example="phc_...",
        ),
        SecretDefinition(
            "POSTHOG_HOST",
            "PostHog host — Origin of your PostHog instance (US cloud, EU cloud, or self-hosted).",
            required=False,
            example="https://us.i.posthog.com",
            default="https://us.i.posthog.com",
        ),
        SecretDefinition(
            "POSTHOG_GROUP_TYPE",
            "PostHog group type.",
            required=False,
            default="company",
        ),
    )

    def __init__(
        self,
        api_key: str | None = None,
        *,
        host: str | None = None,
        flush_at: int = 20,
        flush_interval_ms: int = 10_000,
        group_type: str | None = None,
        timeout: float = 10,
        fetch_retry_count: int = 3,
        fetch_retry_delay_ms: int = 3000,
    ) -> None:
        self._key = (
            os.environ.get("POSTHOG_API_KEY", "") if api_key is None else api_key
        )
        origin = host or os.environ.get("POSTHOG_HOST") or "https://us.i.posthog.com"
        self._url = f"{origin.rstrip('/')}/batch/"
        self._group_type = (
            os.environ.get("POSTHOG_GROUP_TYPE", "company")
            if group_type is None
            else group_type
        )
        self._flush_at = max(1, flush_at or 20)
        self._retry_count = max(0, fetch_retry_count)
        self._retry_delay = max(0, fetch_retry_delay_ms) / 1000
        self._batch_size = max(self._flush_at, 100)
        self._interval = max(0, flush_interval_ms) / 1000
        self._capacity = max(1000, self._flush_at)
        self._queue: deque[dict[str, object]] = deque(maxlen=self._capacity)
        self._wake = asyncio.Event()
        self._flush_lock = asyncio.Lock()
        self._worker: asyncio.Task[None] | None = None
        self._closed = False
        self._http = PrivateEndpoint(timeout)
        if not self._key:
            _logger.warning("PostHog analytics is disabled. Configure POSTHOG_API_KEY.")

    def _enqueue(
        self,
        event: str,
        identity: str,
        properties: Mapping[str, object],
        timestamp: datetime | None = None,
    ) -> None:
        if not self._key or self._closed:
            return
        self._queue.append(
            {
                "event": event,
                "distinct_id": identity,
                "properties": safe_value(
                    {
                        "$lib": "molecule-python",
                        **properties,
                        "$is_server": True,
                        "$geoip_disable": True,
                    }
                ),
                "timestamp": analytics_time(timestamp),
                "uuid": str(uuid4()),
            }
        )
        if self._worker is None:
            self._worker = asyncio.create_task(self._run())
        if len(self._queue) >= self._flush_at:
            self._wake.set()

    async def identify(self, user: AnalyticsUser) -> None:
        fields: dict[str, object] = {
            key: value
            for key, value in (("email", user.get("email")), ("name", user.get("name")))
            if value is not None
        }
        fields.update(user.get("traits", {}))
        explicit_set = fields.pop("$set", None)
        set_once = fields.pop("$set_once", None)
        anonymous = fields.pop("$anon_distinct_id", None)
        values = {
            "$set": explicit_set
            if isinstance(explicit_set, (Mapping, list, tuple)) or explicit_set
            else fields,
            "$set_once": set_once
            if isinstance(set_once, (Mapping, list, tuple)) or set_once
            else {},
        }
        if anonymous is not None:
            values["$anon_distinct_id"] = anonymous
        self._enqueue("$identify", user["userId"], values)

    async def track(self, event: AnalyticsEvent) -> None:
        self._enqueue(
            event["name"],
            _identity(event),
            event.get("properties", {}),
            event.get("timestamp"),
        )

    async def page(self, page: AnalyticsPage) -> None:
        standard = {
            "$current_url": page.get("url"),
            "$pathname": page.get("path"),
            "$referrer": page.get("referrer"),
            "page_name": page.get("name"),
            "page_category": page.get("category"),
        }
        properties = {
            key: value for key, value in standard.items() if value is not None
        }
        self._enqueue(
            "$pageview", _identity(page), {**properties, **page.get("properties", {})}
        )

    async def group(
        self, group_id: str, traits: Mapping[str, object] | None = None
    ) -> None:
        self._enqueue(
            "$groupidentify",
            f"${self._group_type}_{group_id}",
            {
                "$group_type": self._group_type,
                "$group_key": group_id,
                "$group_set": traits or {},
            },
        )

    async def reset(self) -> None:
        """The server-side provider has no ambient user identity to reset."""

    async def _run(self) -> None:
        while True:
            try:
                await asyncio.wait_for(
                    self._wake.wait(), timeout=self._interval or None
                )
            except TimeoutError:
                pass
            self._wake.clear()
            try:
                await self.flush()
            except RuntimeError as error:
                _logger.warning("%s", error)

    async def _send(self, payload: bytes) -> None:
        for attempt in range(self._retry_count + 1):
            try:
                reply = await self._http.post(self._url, payload, read_body=False)
                if reply.is_success:
                    return
                error = _DeliveryError(
                    f"PostHog rejected a batch (HTTP {reply.status_code}).",
                    reply.status_code,
                )
            except (httpx.HTTPError, httpx.InvalidURL, TimeoutError) as failure:
                error = _DeliveryError(
                    f"PostHog request failed ({type(failure).__name__})."
                )
            if not error.retryable or attempt == self._retry_count:
                raise error from None
            await asyncio.sleep(self._retry_delay)

    def _restore(self, batch: list[dict[str, object]]) -> None:
        capacity = self._capacity - len(self._queue)
        if capacity:
            self._queue.extendleft(reversed(batch[-capacity:]))

    async def _drain(self) -> None:
        async with self._flush_lock:
            remaining = len(self._queue)
            while remaining and self._queue:
                count = min(remaining, len(self._queue), self._batch_size)
                batch = [self._queue.popleft() for _ in range(count)]
                try:
                    payload = encode_payload(
                        {"api_key": self._key, "batch": batch, "sent_at": analytics_time()}
                    )
                except (TypeError, ValueError):
                    raise RuntimeError("PostHog could not encode an analytics batch.") from None
                try:
                    await self._send(payload)
                except asyncio.CancelledError:
                    self._restore(batch)
                    raise
                except _DeliveryError as error:
                    if error.status == 413 and count > 1:
                        self._batch_size = max(1, count // 2)
                        self._restore(batch)
                        continue
                    if error.status is None:
                        self._restore(batch)
                    raise
                remaining -= count

    async def flush(self) -> None:
        if not self._closed and self._key:
            await self._drain()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._worker is not None:
            self._worker.cancel()
            await asyncio.gather(self._worker, return_exceptions=True)
        try:
            async with asyncio.timeout(30):
                await self._drain()
        except (TimeoutError, RuntimeError):
            _logger.warning("PostHog could not drain its analytics queue at shutdown.")
        finally:
            self._queue.clear()
            await self._http.close()


_default_lock = Lock()
_default_provider: PostHogAnalytics | None = None


def get_default_provider() -> PostHogAnalytics:
    """Return the lazy process-wide provider used by the compatibility API."""
    global _default_provider
    with _default_lock:
        if _default_provider is None:
            _default_provider = PostHogAnalytics()
        return _default_provider


async def shutdown() -> None:
    """Drain the shared provider at process shutdown."""
    global _default_provider
    with _default_lock:
        provider, _default_provider = _default_provider, None
    if provider is not None:
        await provider.close()


def create_client(api_key: str | None = None, host: str | None = None) -> "Posthog":
    """Open the raw PostHog SDK for advanced operations outside the provider."""
    from posthog import Posthog

    key = os.getenv("POSTHOG_API_KEY", "") if api_key is None else api_key
    origin = host or os.getenv("POSTHOG_HOST") or "https://us.i.posthog.com"
    return Posthog(key, host=origin, disabled=not key)
