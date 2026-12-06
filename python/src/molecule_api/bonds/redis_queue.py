"""BullMQ-compatible Redis queues shared by Python and TypeScript workers."""

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime
from typing import TypeVar
from urllib.parse import quote
from uuid import uuid4

from bullmq import Job, Queue, Worker
from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from molecule_api.queue import (
    MessageHandler,
    QueueCreateOptions,
    QueueMessage,
    ReceivedMessage,
    ReceiveOptions,
)
from molecule_api.secrets import SecretDefinition

logger = logging.getLogger(__name__)
T = TypeVar("T")


async def _ignore_ack() -> None:
    pass


def _job_data(message: QueueMessage[object]) -> dict:
    identifier = message.get("id")
    if identifier is None:
        identifier = message.get("deduplicationId")
    if identifier is None:
        identifier = str(uuid4())
    envelope = {"__molecule_queue_envelope": 1, "body": message["body"]}
    if "attributes" in message:
        envelope["attributes"] = dict(message["attributes"])
    return {
        "name": "message",
        "data": envelope,
        "opts": {
            "jobId": identifier,
            "delay": int(message.get("delaySeconds", 0) * 1000),
            "attempts": 3,
            "backoff": {"type": "exponential", "delay": 1000},
        },
    }


def _received(
    job: Job,
    *,
    ack: Callable[[], Awaitable[None]],
    nack: Callable[[], Awaitable[None]] | None = None,
) -> ReceivedMessage[object]:
    data = job.data
    envelope = isinstance(data, dict) and data.get("__molecule_queue_envelope") == 1
    return ReceivedMessage(
        id=job.id or "",
        body=data.get("body") if envelope else data,
        receipt_handle=job.id or "",
        attributes=data.get("attributes") if envelope else None,
        receive_count=job.attemptsMade + 1,
        sent_timestamp=datetime.fromtimestamp(job.timestamp / 1000, UTC)
        if job.timestamp
        else None,
        _ack=ack,
        _nack=nack,
    )


class RedisQueue:
    """Use BullMQ workers for leased consumption and waiting jobs for pull peeks."""

    def __init__(self, name: str, url: str, prefix: str, timeout: float) -> None:
        self.name = name
        self._url = url
        self._prefix = prefix
        self._closed = False
        self._workers: dict[Worker, asyncio.Task[None] | None] = {}
        client = Redis.from_url(
            url,
            decode_responses=True,
            socket_timeout=timeout,
            socket_connect_timeout=timeout,
            retry=Retry(NoBackoff(), 0),
        )
        self._queue = Queue(name, {"connection": client, "prefix": prefix})

    async def _run(self, operation: Callable[[], Awaitable[T]]) -> T:
        if self._closed:
            raise RuntimeError(f"Redis queue {self.name!r} is closed.")
        try:
            return await operation()
        except (RedisConnectionError, RedisTimeoutError):
            raise ConnectionError(
                f"Redis queue {self.name!r} is unavailable. Check REDIS_URL or Redis connection settings."
            ) from None

    async def send(self, message: QueueMessage[object]) -> str:
        job = _job_data(message)
        added = await self._run(
            lambda: self._queue.add(job["name"], job["data"], job["opts"])
        )
        return added.id or job["opts"]["jobId"]

    async def send_batch(self, messages: Sequence[QueueMessage[object]]) -> list[str]:
        if not messages:
            return []
        jobs = await self._run(
            lambda: self._queue.addBulk([_job_data(message) for message in messages])
        )
        return [job.id or "" for job in jobs]

    async def receive(
        self, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]:
        options = options or {}
        if options.get("visibilityTimeout"):
            logger.warning("Redis queue receive peeks at waiting jobs without a lease.")
        limit = options.get("maxMessages", 10)
        if limit <= 0:
            return []
        jobs = await self._run(lambda: self._queue.getJobs(["waiting"], 0, limit - 1))
        return [_received(job, ack=job.remove) for job in jobs]

    def subscribe(
        self, handler: MessageHandler, options: ReceiveOptions | None = None
    ) -> Callable[[], None]:
        if self._closed:
            raise RuntimeError(f"Redis queue {self.name!r} is closed.")

        async def process(job: Job, _token: str) -> None:
            rejected = False

            async def nack() -> None:
                nonlocal rejected
                rejected = True

            try:
                await handler(_received(job, ack=_ignore_ack, nack=nack))
            except Exception:  # noqa: BLE001 - prevent persisting application exception details in Redis
                raise RuntimeError("The Redis queue subscriber failed.") from None
            if rejected:
                raise RuntimeError("The Redis queue subscriber rejected the message.")

        def worker_error(error: Exception, *_args: object) -> None:
            logger.warning("Redis queue worker encountered %s.", type(error).__name__)

        worker = Worker(
            self.name,
            process,
            {
                "connection": self._url,
                "prefix": self._prefix,
                "concurrency": max(1, (options or {}).get("maxMessages", 1)),
            },
        )
        worker.on("error", worker_error)
        self._workers[worker] = None
        return lambda: self._stop(worker)

    def _stop(self, worker: Worker) -> None:
        if worker in self._workers and self._workers[worker] is None:
            task = asyncio.create_task(worker.close())
            self._workers[worker] = task

            def discard(closed: asyncio.Task[None]) -> None:
                self._workers.pop(worker, None)
                if not closed.cancelled() and (error := closed.exception()):
                    logger.warning(
                        "Redis queue worker shutdown raised %s.", type(error).__name__
                    )

            task.add_done_callback(discard)

    async def size(self) -> int:
        counts = await self._run(
            lambda: self._queue.getJobCounts("waiting", "active", "delayed")
        )
        return sum(counts.values())

    async def purge(self) -> None:
        await self._run(self._queue.drain)

    async def ping(self) -> None:
        await self._run(self._queue.client.ping)

    async def delete(self) -> None:
        await self._run(lambda: self._queue.obliterate(force=True))

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            for worker in self._workers:
                self._stop(worker)
            await asyncio.gather(*[task for task in self._workers.values() if task])
        finally:
            await self._queue.close()


class RedisQueues:
    """Create Redis queues on demand and close their workers on application shutdown."""

    secret_definitions = (
        SecretDefinition(
            "REDIS_URL",
            "Redis connection URL. Use rediss:// for TLS.",
            required=False,
            example="redis://localhost:6379",
            default="redis://localhost:6379",
        ),
    )

    def __init__(
        self, url: str, *, prefix: str = "molecule:queue:", timeout: float = 2
    ) -> None:
        self._url = url
        self._prefix = prefix
        self._timeout = timeout
        self._queues: dict[str, RedisQueue] = {}
        self._probe: RedisQueue | None = None

    @classmethod
    def from_environment(cls) -> "RedisQueues":
        url = os.environ.get("REDIS_URL")
        if url is None:
            host = os.environ.get("REDIS_HOST", "localhost")
            if ":" in host and not host.startswith("["):
                host = f"[{host}]"
            port = int(os.environ.get("REDIS_PORT", "6379"))
            password = os.environ.get("REDIS_PASSWORD")
            auth = f":{quote(password, safe='')}@" if password else ""
            url = f"redis://{auth}{host}:{port}"
        return cls(url)

    def _new_queue(self, name: str) -> RedisQueue:
        return RedisQueue(name, self._url, self._prefix, self._timeout)

    def queue(self, name: str) -> RedisQueue:
        if name not in self._queues:
            self._queues[name] = self._new_queue(name)
        return self._queues[name]

    async def create_queue(
        self, name: str, options: QueueCreateOptions | None = None
    ) -> RedisQueue:
        return self.queue(name)

    async def list_queues(self) -> list[str]:
        return list(self._queues)

    async def delete_queue(self, name: str) -> None:
        if (queue := self._queues.pop(name, None)) is not None:
            await queue.close()
        queue = self._new_queue(name)
        try:
            await queue.delete()
        finally:
            await queue.close()

    async def ping(self) -> None:
        if self._probe is None:
            self._probe = self._new_queue("__molecule_readiness__")
        await self._probe.ping()

    async def close(self) -> None:
        queues = list(self._queues.values())
        self._queues.clear()
        if self._probe is not None:
            queues.append(self._probe)
            self._probe = None
        await asyncio.gather(*(queue.close() for queue in queues))
