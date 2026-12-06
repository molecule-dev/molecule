"""In-memory queues with visibility leases, long polling, FIFO, and dead lettering."""

import asyncio
import json
import logging
from collections.abc import Callable, Sequence
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from time import monotonic
from uuid import uuid4

from molecule_api.queue import (
    MessageHandler,
    QueueCreateOptions,
    QueueMessage,
    ReceivedMessage,
    ReceiveOptions,
)

_DEDUP_SECONDS = 300
logger = logging.getLogger(__name__)


@dataclass(eq=False)
class _Stored:
    id: str
    message: QueueMessage[object]
    sent_at: datetime
    visible_at: float
    retain_until: float
    receipt: str | None = None
    lease_until: float = 0.0
    received: int = 0


class MemoryQueue:
    """A named queue whose mutations run on one event loop."""

    def __init__(
        self,
        name: str,
        options: QueueCreateOptions,
        resolve_queue: Callable[[str], "MemoryQueue"],
        *,
        visibility_timeout: float,
        max_receive_count: int,
        redelivery_delay: float,
        handler_retry_delay: float,
    ) -> None:
        self.name = name
        self._options = options.copy()
        self._resolve_queue = resolve_queue
        self._visibility = options.get("visibilityTimeout", visibility_timeout)
        self._cap = options.get("deadLetterQueue", {}).get(
            "maxReceiveCount", max_receive_count
        )
        self._redelivery = redelivery_delay
        self._handler_retry = handler_retry_delay
        self._fifo = options.get("fifo", False)
        self._closed = False
        self._messages: list[_Stored] = []
        self._dedup: dict[str, tuple[str, float]] = {}
        self._changed = asyncio.Event()
        self._workers: set[asyncio.Task[None]] = set()

    def _notify(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()

    def _enqueue(self, message: QueueMessage[object]) -> str:
        if self._closed:
            raise RuntimeError(f"Memory queue {self.name!r} is closed.")
        now = monotonic()
        deduplication = message.get("deduplicationId") if self._fifo else None
        if deduplication:
            self._dedup = {
                key: item for key, item in self._dedup.items() if item[1] > now
            }
            if known := self._dedup.get(deduplication):
                return known[0]
        if (maximum := self._options.get("maxMessageSize")) is not None:
            size = len(
                json.dumps(
                    message["body"], separators=(",", ":"), ensure_ascii=False
                ).encode()
            )
            if size > maximum:
                raise ValueError("The message exceeds the configured queue size limit.")
        identifier = message.get("id", str(uuid4()))
        delay = max(0, message.get("delaySeconds", 0))
        retention = self._options.get("messageRetentionSeconds", float("inf"))
        self._messages.append(
            _Stored(
                identifier,
                deepcopy(message),
                datetime.now(UTC),
                now + delay,
                now + retention,
            )
        )
        if deduplication:
            self._dedup[deduplication] = (identifier, now + _DEDUP_SECONDS)
        self._notify()
        return identifier

    async def send(self, message: QueueMessage[object]) -> str:
        return self._enqueue(message)

    async def send_batch(self, messages: Sequence[QueueMessage[object]]) -> list[str]:
        return [self._enqueue(message) for message in messages]

    def _dead_letter(self, item: _Stored, now: float) -> bool:
        name = self._options.get("deadLetterQueue", {}).get("name")
        if name and name != self.name:
            forwarded = {**item.message, "id": item.id, "delaySeconds": 0}
            forwarded.pop("deduplicationId", None)
            try:
                self._resolve_queue(name)._enqueue(forwarded)
            except (ValueError, RuntimeError):
                logger.error(
                    "Could not move a message from %s to its dead-letter queue.",
                    self.name,
                )
                item.visible_at = now + max(self._handler_retry, 0.01)
                return False
        else:
            logger.warning("A message in %s exceeded its delivery limit.", self.name)
        self._messages.remove(item)
        return True

    def _lease(
        self, limit: int, visibility_timeout: float, now: float
    ) -> list[ReceivedMessage[object]]:
        leased = []
        blocked = (
            {
                item.message.get("groupId", "")
                for item in self._messages
                if item.lease_until > now
            }
            if self._fifo
            else set()
        )
        for item in tuple(self._messages):
            if len(leased) >= limit:
                break
            if item.lease_until > now:
                continue
            if item.retain_until <= now:
                self._messages.remove(item)
                continue
            if self._fifo:
                group = item.message.get("groupId", "")
                if group in blocked:
                    continue
                blocked.add(group)
            if item.visible_at > now:
                continue
            if item.received >= self._cap:
                if self._dead_letter(item, now) and self._fifo:
                    blocked.discard(item.message.get("groupId", ""))
                continue
            item.received += 1
            item.receipt = str(uuid4())
            item.lease_until = now + visibility_timeout
            leased.append(self._received(item, item.receipt))
        return leased

    def _received(self, item: _Stored, receipt: str) -> ReceivedMessage[object]:
        async def ack() -> None:
            if item.receipt == receipt and item in self._messages:
                self._messages.remove(item)
                self._notify()

        async def nack() -> None:
            self._retry(item, receipt, self._redelivery)

        return ReceivedMessage(
            id=item.id,
            body=deepcopy(item.message["body"]),
            receipt_handle=receipt,
            _ack=ack,
            _nack=nack,
            attributes=deepcopy(item.message.get("attributes")),
            receive_count=item.received,
            sent_timestamp=item.sent_at,
        )

    def _retry(self, item: _Stored, receipt: str, delay: float) -> None:
        if item.receipt != receipt or item not in self._messages:
            return
        item.receipt = None
        item.lease_until = 0
        item.visible_at = monotonic() + delay
        self._notify()

    def _wake_time(self, now: float, deadline: float) -> float | None:
        following = deadline
        for item in self._messages:
            if item.lease_until > now:
                following = min(following, item.lease_until)
            else:
                for pending in (item.visible_at, item.retain_until):
                    if pending > now:
                        following = min(following, pending)
        return None if following == float("inf") else max(0, following - monotonic())

    async def _receive(
        self,
        limit: int,
        visibility_timeout: float,
        deadline: float,
        stopped: asyncio.Event | None = None,
    ) -> list[ReceivedMessage[object]]:
        while not self._closed and (stopped is None or not stopped.is_set()):
            now = monotonic()
            results = self._lease(limit, visibility_timeout, now)
            if results or now >= deadline:
                return results
            try:
                async with asyncio.timeout(self._wake_time(now, deadline)):
                    await self._changed.wait()
            except TimeoutError:
                continue
        return []

    async def receive(
        self, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]:
        options = options or {}
        limit = options.get("maxMessages", 10)
        if limit <= 0:
            return []
        return await self._receive(
            limit,
            max(0, options.get("visibilityTimeout", self._visibility)),
            monotonic() + max(0, options.get("waitTimeSeconds", 0)),
        )

    def subscribe(
        self, handler: MessageHandler, options: ReceiveOptions | None = None
    ) -> Callable[[], None]:
        if self._closed:
            raise RuntimeError(f"Memory queue {self.name!r} is closed.")
        options = options or {}
        stopped = asyncio.Event()
        visibility = max(0, options.get("visibilityTimeout", self._visibility))
        for _ in range(max(1, options.get("maxMessages", 1))):
            task = asyncio.create_task(self._worker(handler, visibility, stopped))
            self._workers.add(task)
            task.add_done_callback(self._workers.discard)

        def unsubscribe() -> None:
            stopped.set()
            self._notify()

        return unsubscribe

    async def _worker(
        self, handler: MessageHandler, visibility: float, stopped: asyncio.Event
    ) -> None:
        while not stopped.is_set():
            messages = await self._receive(1, visibility, float("inf"), stopped)
            if not messages:
                return
            message = messages[0]
            try:
                await handler(message)
            except Exception:  # noqa: BLE001 - handle callback failures without exposing message content
                logger.warning(
                    "A subscriber on %s failed. The message will retry.", self.name
                )
                for item in self._messages:
                    if item.receipt == message.receipt_handle:
                        self._retry(item, message.receipt_handle, self._handler_retry)
                        break
            else:
                await message.ack()

    async def size(self) -> int:
        return len(self._messages)

    async def purge(self) -> None:
        self._messages.clear()
        self._notify()

    async def close(self) -> None:
        self._closed = True
        self._messages.clear()
        self._dedup.clear()
        self._notify()
        pending = self._workers - {asyncio.current_task()}
        for worker in pending:
            worker.cancel()
        await asyncio.gather(*pending, return_exceptions=True)


class MemoryQueues:
    """Create and manage application-local queues."""

    def __init__(
        self,
        *,
        visibility_timeout: float = 30,
        max_receive_count: int = 3,
        redelivery_delay: float = 0,
        handler_retry_delay: float = 1,
    ) -> None:
        self._queues: dict[str, MemoryQueue] = {}
        self._visibility = visibility_timeout
        self._cap = max_receive_count
        self._redelivery = redelivery_delay
        self._handler_retry = handler_retry_delay

    def _get_or_create(self, name: str, options: QueueCreateOptions) -> MemoryQueue:
        if name not in self._queues:
            self._queues[name] = MemoryQueue(
                name,
                options,
                self.queue,
                visibility_timeout=self._visibility,
                max_receive_count=self._cap,
                redelivery_delay=self._redelivery,
                handler_retry_delay=self._handler_retry,
            )
        return self._queues[name]

    def queue(self, name: str) -> MemoryQueue:
        return self._get_or_create(name, {})

    async def create_queue(
        self, name: str, options: QueueCreateOptions | None = None
    ) -> MemoryQueue:
        return self._get_or_create(name, options or {})

    async def list_queues(self) -> list[str]:
        return list(self._queues)

    async def delete_queue(self, name: str) -> None:
        if (queue := self._queues.pop(name, None)) is not None:
            await queue.close()

    async def close(self) -> None:
        queues = list(self._queues.values())
        self._queues.clear()
        for queue in queues:
            await queue.close()
