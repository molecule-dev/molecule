"""In-process doubles for database, cache, email, logging, and queues."""

import asyncio
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

from molecule_api.bonds.structured_logging import FilteredLogger
from molecule_api.cache import DEFAULT_CACHE_OPTIONS, CacheOptions
from molecule_api.database import QueryResult, Values
from molecule_api.emails import Address, EmailMessage, EmailSendResult
from molecule_api.logger import LogLevel, MessageLevel
from molecule_api.queue import (
    MessageHandler,
    QueueCreateOptions,
    QueueMessage,
    ReceivedMessage,
    ReceiveOptions,
)


@dataclass(frozen=True)
class RecordedQuery:
    text: str
    values: Values


class MockDatabase:
    def __init__(self) -> None:
        self.queries: list[RecordedQuery] = []
        self._default = QueryResult([], 0)
        self._queued: deque[QueryResult] = deque()

    def set_query_result(self, result: QueryResult) -> None:
        self._default = result

    def set_query_result_once(self, result: QueryResult) -> None:
        self._queued.append(result)

    def reset(self) -> None:
        self.queries.clear()
        self._default = QueryResult([], 0)
        self._queued.clear()

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        self.queries.append(RecordedQuery(text, tuple(values)))
        return self._queued.popleft() if self._queued else self._default

    @asynccontextmanager
    async def connect(self) -> AsyncIterator["MockDatabase"]:
        yield self

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator["MockDatabase"]:
        yield self

    async def open(self) -> None:
        pass

    async def close(self) -> None:
        pass

    async def migrate(self, scripts: Sequence[str]) -> None:
        for script in scripts:
            await self.query(script)

    def stats(self) -> dict[str, int]:
        return {"total": 1, "idle": 1, "waiting": 0}


@dataclass(frozen=True)
class CacheEntry:
    value: object
    tags: tuple[str, ...] = ()


class MockCache:
    def __init__(self) -> None:
        self.store: dict[str, CacheEntry] = {}

    def reset(self) -> None:
        self.store.clear()

    async def get(self, key: str) -> object:
        entry = self.store.get(key)
        return entry.value if entry is not None else None

    async def set(
        self, key: str, value: object, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None:
        self.store[key] = CacheEntry(value, options.tags)

    async def delete(self, key: str) -> bool:
        return self.store.pop(key, None) is not None

    async def has(self, key: str) -> bool:
        return key in self.store

    async def get_many(self, keys: Iterable[str]) -> dict[str, object]:
        return {key: self.store[key].value for key in keys if key in self.store}

    async def set_many(
        self,
        entries: Iterable[tuple[str, object]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> None:
        for key, value in entries:
            await self.set(key, value, options)

    async def delete_many(self, keys: Iterable[str]) -> int:
        return sum(self.store.pop(key, None) is not None for key in keys)

    async def invalidate_tag(self, tag: str) -> None:
        for key, entry in list(self.store.items()):
            if tag in entry.tags:
                del self.store[key]

    async def clear(self) -> None:
        self.reset()

    async def close(self) -> None:
        pass

    async def get_or_set(
        self,
        key: str,
        factory: Callable[[], Awaitable[object]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> object:
        entry = self.store.get(key)
        if entry is not None:
            return entry.value
        value = await factory()
        await self.set(key, value, options)
        return value


class MockEmail:
    def __init__(self) -> None:
        self.sent_messages: list[EmailMessage] = []
        self._error: Exception | None = None

    def reset(self) -> None:
        self.sent_messages.clear()
        self._error = None

    def fail_next(self, error: Exception) -> None:
        self._error = error

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        error, self._error = self._error, None
        if error is not None:
            raise error
        self.sent_messages.append(message)
        recipients = (
            (message.to,) if isinstance(message.to, (str, Address)) else message.to
        )
        accepted = tuple(
            item.address if isinstance(item, Address) else item for item in recipients
        )
        return EmailSendResult(accepted, message_id=f"mock-{uuid4()}", response="OK")


@dataclass(frozen=True)
class LogEntry:
    level: MessageLevel
    message: object
    args: tuple[object, ...]
    timestamp: datetime


class MockLogger(FilteredLogger):
    def __init__(self) -> None:
        super().__init__()
        self.logs: list[LogEntry] = []

    def set_level(self, level: LogLevel) -> None:
        super().set_level("trace")

    def reset(self) -> None:
        self.logs.clear()

    def get_logs_by_level(self, level: MessageLevel) -> list[LogEntry]:
        return [entry for entry in self.logs if entry.level == level]

    def _output(self, level: MessageLevel, args: tuple[object, ...]) -> None:
        self.logs.append(
            LogEntry(level, args[0] if args else None, args[1:], datetime.now(UTC))
        )


@dataclass(frozen=True)
class QueuedMessage:
    id: str
    body: object


class MockQueue:
    def __init__(self, name: str) -> None:
        self.name = name
        self.messages: list[QueuedMessage] = []
        self._subscribers: dict[str, MessageHandler] = {}
        self._tasks: set[asyncio.Task[None]] = set()

    def _received(self, message: QueuedMessage) -> ReceivedMessage[object]:
        async def acknowledge() -> None:
            for index, queued in enumerate(self.messages):
                if queued.id == message.id:
                    del self.messages[index]
                    return

        return ReceivedMessage(message.id, message.body, message.id, acknowledge)

    async def send(self, message: QueueMessage[object]) -> str:
        entry = QueuedMessage(message.get("id", str(uuid4())), message["body"])
        self.messages.append(entry)

        async def deliver(handler: MessageHandler) -> None:
            await handler(self._received(entry))

        for handler in self._subscribers.values():
            task = asyncio.create_task(deliver(handler))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
        return entry.id

    async def send_batch(self, messages: Sequence[QueueMessage[object]]) -> list[str]:
        return [await self.send(message) for message in messages]

    async def receive(
        self, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]:
        count = max(0, (options or {}).get("maxMessages", 10))
        return [self._received(message) for message in self.messages[:count]]

    def subscribe(
        self, handler: MessageHandler, options: ReceiveOptions | None = None
    ) -> Callable[[], None]:
        key = uuid4().hex
        self._subscribers[key] = handler

        def unsubscribe() -> None:
            self._subscribers.pop(key, None)

        return unsubscribe

    async def size(self) -> int:
        return len(self.messages)

    async def purge(self) -> None:
        self.messages.clear()

    async def close(self) -> None:
        self._subscribers.clear()
        if self._tasks:
            await asyncio.gather(*self._tasks)


class MockQueues:
    def __init__(self) -> None:
        self.queues: dict[str, MockQueue] = {}

    def reset(self) -> None:
        self.queues.clear()

    def queue(self, name: str) -> MockQueue:
        if name not in self.queues:
            self.queues[name] = MockQueue(name)
        return self.queues[name]

    async def create_queue(
        self, name: str, options: QueueCreateOptions | None = None
    ) -> MockQueue:
        return self.queue(name)

    async def list_queues(self) -> list[str]:
        return list(self.queues)

    async def delete_queue(self, name: str) -> None:
        self.queues.pop(name, None)

    async def close(self) -> None:
        for queue in self.queues.values():
            await queue.close()


create_mock_database = MockDatabase
create_mock_cache = MockCache
create_mock_email = MockEmail
create_mock_logger = MockLogger
create_mock_queue = MockQueues
mock_database = create_mock_database()
mock_cache = create_mock_cache()
mock_email = create_mock_email()
mock_logger = create_mock_logger()
mock_queue = create_mock_queue()
