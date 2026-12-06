"""Bounded Axiom NDJSON ingestion shared by the analytics and logging bonds."""

import asyncio
import logging
import os
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from threading import Lock
from time import monotonic
from urllib.parse import quote

import httpx

from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.bonds.structured_logging import safe_value
from molecule_api.secrets import SecretDefinition

_logger = logging.getLogger(__name__)
AXIOM_SECRETS = (
    SecretDefinition("AXIOM_TOKEN", "Axiom ingest token."),
    SecretDefinition("AXIOM_DATASET", "Target Axiom dataset."),
    SecretDefinition(
        "AXIOM_ORG_ID", "Axiom organization ID for personal tokens.", required=False
    ),
    SecretDefinition("AXIOM_EDGE_URL", "Regional Axiom ingest origin.", required=False),
)


@dataclass(frozen=True)
class AxiomOptions:
    token: str | None = field(default=None, repr=False)
    dataset: str | None = None
    org_id: str | None = None
    edge_url: str | None = field(default=None, repr=False)
    stamp: Mapping[str, object] = field(default_factory=dict, repr=False)
    flush_interval_ms: int = 2000
    max_batch_events: int = 500
    max_batch_bytes: int = 1_000_000
    max_queue_events: int = 10_000
    max_queue_bytes: int = 32_000_000
    max_retries: int = 4
    retry_base_ms: int = 500
    timeout_ms: int = 10_000
    before_send: Callable[[dict[str, object]], Mapping[str, object] | None] | None = (
        None
    )
    warn: Callable[[str], None] | None = None


def axiom_ingest_url(dataset: str, edge_url: str | None = None) -> str:
    name = quote(dataset, safe="")
    edge = (edge_url or "").strip().rstrip("/")
    return (
        f"{edge}/v1/ingest/{name}"
        if edge
        else f"https://api.axiom.co/v1/datasets/{name}/ingest"
    )


def retry_after_seconds(header: str | None) -> float | None:
    if not header:
        return None
    try:
        delay = float(header)
        if not 0 <= delay < float("inf"):
            return None
    except ValueError:
        try:
            date = parsedate_to_datetime(header)
            delay = (date.astimezone(UTC) - datetime.now(UTC)).total_seconds()
        except (ValueError, TypeError, OverflowError):
            return None
    return min(60.0, max(0.0, delay))


def axiom_time(at: datetime | None = None) -> str:
    timestamp = at or datetime.now(UTC)
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=UTC)
    return (
        timestamp.astimezone(UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def defined_fields(fields: Mapping[str, object]) -> dict[str, object]:
    return {
        key: value for key, value in fields.items() if value is not None and value != ""
    }


def stamped_options(
    options: AxiomOptions | None, identity: Mapping[str, object]
) -> AxiomOptions:
    options = options or AxiomOptions()
    return replace(
        options,
        stamp=defined_fields(
            {"env": os.environ.get("NODE_ENV"), **identity, **options.stamp}
        ),
    )


def _configured(option: str | None, name: str) -> str:
    return (os.environ.get(name, "") if option is None else option).strip()


class AxiomIngester:
    def __init__(self, options: AxiomOptions | None = None) -> None:
        options = options or AxiomOptions()
        token = _configured(options.token, "AXIOM_TOKEN")
        dataset = _configured(options.dataset, "AXIOM_DATASET")
        org_id = _configured(options.org_id, "AXIOM_ORG_ID")
        edge = _configured(options.edge_url, "AXIOM_EDGE_URL")
        self.enabled = bool(token and dataset)
        self.dataset = dataset if self.enabled else None
        self._url = axiom_ingest_url(dataset, edge)
        self._headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/x-ndjson",
        }
        if org_id:
            self._headers["X-Axiom-Org-Id"] = org_id
        self._http = PrivateEndpoint(max(100, options.timeout_ms) / 1000)
        self._stamp = dict(options.stamp)
        self._before_send = options.before_send
        self._warn_sink = options.warn or _logger.warning
        self._interval = max(50, options.flush_interval_ms) / 1000
        self._batch_events = min(10_000, max(1, options.max_batch_events))
        self._batch_bytes = max(1024, options.max_batch_bytes)
        self._queue_events = max(1, options.max_queue_events)
        self._queue_bytes = max(self._batch_bytes, options.max_queue_bytes)
        self._retries = max(0, options.max_retries)
        self._retry_base = max(1, options.retry_base_ms) / 1000
        self._lock = Lock()
        self._buffer: deque[bytes] = deque()
        self._pending_bytes = 0
        self._queued = self._sent = self._dropped = 0
        self._closed = False
        self._last_warn: dict[str, float] = {}
        self._loop: asyncio.AbstractEventLoop | None = None
        self._wake = asyncio.Event()
        self._shutdown_lock = asyncio.Lock()
        self._worker: asyncio.Task[None] | None = None
        self._flushing: asyncio.Task[None] | None = None

    def _warn(self, category: str, message: str) -> None:
        with self._lock:
            now = monotonic()
            if now - self._last_warn.get(category, float("-inf")) < 60:
                return
            self._last_warn[category] = now
        try:
            self._warn_sink(f"Axiom ingest: {message}")
        except Exception:  # noqa: BLE001 - custom warning sinks cannot break ingestion
            return

    def _drop(self, category: str, message: str, count: int = 1) -> None:
        with self._lock:
            self._dropped += count
        self._warn(category, message)

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {
                "queued": self._queued,
                "sent": self._sent,
                "dropped": self._dropped,
                "pending": len(self._buffer),
            }

    def start(self) -> None:
        with self._lock:
            if self.enabled and not self._closed and self._worker is None:
                self._loop = asyncio.get_running_loop()
                self._worker = self._loop.create_task(self._run())

    def ingest(self, event: Mapping[str, object]) -> None:
        if not self.enabled:
            return
        try:
            doc = {**self._stamp, **event}
            doc.setdefault("_time", axiom_time())
            result = self._before_send(doc) if self._before_send else doc
            if result is None:
                return
            line = encode_payload(safe_value(result))
        except Exception:  # noqa: BLE001 - a caller serializer or callback may fail
            self._drop("serialization", "could not encode an event")
            return
        rejected, full = self._enqueue(line)
        if rejected:
            self._drop(*rejected)
            return
        try:
            if self._loop is None:
                self.start()
            if full and self._loop is not None:
                self._loop.call_soon_threadsafe(self._wake.set)
        except RuntimeError:
            # Synchronous callers can queue before the application loop starts.
            return

    def _enqueue(self, line: bytes) -> tuple[tuple[str, str] | None, bool]:
        size = len(line) + 1
        with self._lock:
            if self._closed:
                return ("closed", "dropped an event after shutdown"), False
            if size > self._batch_bytes:
                return ("size", "dropped an oversized event"), False
            if (
                len(self._buffer) >= self._queue_events
                or self._pending_bytes + size > self._queue_bytes
            ):
                return ("capacity", "queue is full"), False
            self._buffer.append(line)
            self._pending_bytes += size
            self._queued += 1
            return None, len(self._buffer) >= self._batch_events

    def _batch(self) -> list[bytes]:
        lines: list[bytes] = []
        size = 0
        with self._lock:
            while self._buffer and len(lines) < self._batch_events:
                next_size = len(self._buffer[0]) + 1
                if size + next_size > self._batch_bytes:
                    break
                size += next_size
                lines.append(self._buffer.popleft())
            self._pending_bytes -= size
        return lines

    async def _send(self, lines: list[bytes], retries: int) -> bool:
        body = b"\n".join(lines)
        try:
            for attempt in range(retries + 1):
                delay = self._retry_base * 2**attempt
                try:
                    response = await self._http.post(self._url, body, self._headers)
                    if response.is_success:
                        try:
                            failed = min(
                                len(lines),
                                max(0, int(response.json().get("failed", 0))),
                            )
                        except (AttributeError, ValueError, TypeError, OverflowError):
                            failed = 0
                        with self._lock:
                            self._sent += len(lines) - failed
                        if failed:
                            self._drop(
                                "partial",
                                f"rejected {failed} events in an acknowledged batch",
                                failed,
                            )
                        return True
                    if response.status_code != 429 and response.status_code < 500:
                        self._drop(
                            "rejected",
                            f"refused a batch (HTTP {response.status_code})",
                            len(lines),
                        )
                        return False
                    if response.status_code in {429, 503}:
                        asked = retry_after_seconds(response.headers.get("Retry-After"))
                        if asked is not None:
                            delay = max(self._retry_base, asked)
                except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, ValueError):
                    pass
                if attempt < retries:
                    await asyncio.sleep(delay)
        except asyncio.CancelledError:
            self._drop("interrupted", "an ingest batch was interrupted", len(lines))
            raise
        self._drop("delivery", "dropped an undelivered batch", len(lines))
        return False

    async def _drain(self, *, final: bool = False) -> None:
        while lines := self._batch():
            sent = await self._send(lines, 0 if final else self._retries)
            if not sent and not final:
                break

    async def _run(self) -> None:
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=self._interval)
            except TimeoutError:
                pass
            self._wake.clear()
            await self.flush()

    async def flush(self) -> None:
        if not self.enabled or self._closed:
            return
        if self._flushing is None or self._flushing.done():
            self._flushing = asyncio.create_task(self._drain())
        await asyncio.shield(self._flushing)

    async def shutdown(self, *, deadline_ms: int = 5000) -> None:
        async with self._shutdown_lock:
            if self._closed:
                return
            with self._lock:
                self._closed = True
            if self._worker is not None:
                self._worker.cancel()
                await asyncio.gather(self._worker, return_exceptions=True)
            try:
                if deadline_ms > 0:
                    async with asyncio.timeout(deadline_ms / 1000):
                        if self._flushing is not None:
                            await self._flushing
                        await self._drain(final=True)
            except TimeoutError:
                pass
            finally:
                if self._flushing is not None and not self._flushing.done():
                    self._flushing.cancel()
                    await asyncio.gather(self._flushing, return_exceptions=True)
                with self._lock:
                    pending = len(self._buffer)
                    self._buffer.clear()
                    self._pending_bytes = 0
                if pending:
                    self._drop(
                        "shutdown", f"dropped {pending} events at shutdown", pending
                    )
                await self._http.close()
