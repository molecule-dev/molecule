"""Durable queues through AMQP with native settlement and consumer recovery."""

import asyncio
import json
import logging
import os
from collections.abc import Callable, Sequence
from datetime import UTC
from uuid import uuid4

import aio_pika
from aio_pika.abc import (
    AbstractIncomingMessage,
    AbstractRobustChannel,
    AbstractRobustQueue,
)
from aio_pika.connection import make_url
from aio_pika.exceptions import AMQPException, ChannelInvalidStateError

from molecule_api.queue import (
    MessageHandler,
    QueueCreateOptions,
    QueueMessage,
    ReceivedMessage,
    ReceiveOptions,
)
from molecule_api.secrets import SecretDefinition

logger = logging.getLogger(__name__)


def _arguments(options: QueueCreateOptions) -> dict:
    arguments = {}
    if options.get("messageRetentionSeconds"):
        arguments["x-message-ttl"] = int(options["messageRetentionSeconds"] * 1000)
    if options.get("maxMessageSize"):
        arguments["x-max-length-bytes"] = options["maxMessageSize"]
    if options.get("deadLetterQueue"):
        arguments["x-dead-letter-exchange"] = ""
        arguments["x-dead-letter-routing-key"] = options["deadLetterQueue"]["name"]
    return arguments


class _Delivery:
    def __init__(self, message: AbstractIncomingMessage) -> None:
        self.message = message
        self._lock = asyncio.Lock()

    async def settle(self, *, acknowledge: bool, requeue: bool = True) -> None:
        async with self._lock:
            if self.message.processed:
                return
            try:
                if acknowledge:
                    await self.message.ack()
                else:
                    await self.message.nack(requeue=requeue)
            except ChannelInvalidStateError:
                # The broker has already recovered an unsettled delivery from this channel.
                return

    async def ack(self) -> None:
        await self.settle(acknowledge=True)

    async def nack(self) -> None:
        await self.settle(acknowledge=False)

    def received(self) -> ReceivedMessage[object]:
        message = self.message
        body = message.body.decode("utf-8", errors="replace")
        try:
            body = json.loads(body)
        except ValueError:
            pass
        headers = dict(message.headers)
        deaths = headers.get("x-death") or []
        receipt = str(message.delivery_tag)
        return ReceivedMessage(
            id=message.message_id or receipt,
            body=body,
            receipt_handle=receipt,
            attributes=headers,
            receive_count=deaths[0].get("count", 1) if deaths else 1,
            sent_timestamp=message.timestamp.astimezone(UTC)
            if message.timestamp
            else None,
            _ack=self.ack,
            _nack=self.nack,
        )


class RabbitMQQueue:
    """Use a durable queue and preserve its declaration on every connection."""

    def __init__(self, name: str, provider: "RabbitMQQueues") -> None:
        self.name = name
        self._provider = provider
        self._arguments: dict = {}
        self._channel: AbstractRobustChannel | None = None
        self._closed = False
        self._lock = asyncio.Lock()
        self._subscriptions: dict[asyncio.Task, asyncio.Event] = {}

    async def _main_channel(self) -> AbstractRobustChannel:
        if self._closed:
            raise RuntimeError(f"RabbitMQ queue {self.name!r} is closed.")
        if self._channel is None or self._channel.is_closed:
            self._channel = await self._provider._channel()
        return self._channel

    async def _declare(self, channel: AbstractRobustChannel) -> AbstractRobustQueue:
        # Restore subscriptions automatically. Producers declare afresh on each operation.
        return await channel.declare_queue(
            self.name, durable=True, arguments=self._arguments, robust=False
        )

    async def _create(self, options: QueueCreateOptions) -> None:
        async with self._lock:
            channel = await self._main_channel()
            arguments = _arguments(options)
            await channel.declare_queue(
                self.name, durable=True, arguments=arguments, robust=False
            )
            self._arguments = arguments

    async def send(self, message: QueueMessage[object]) -> str:
        identifier = message.get("id")
        if identifier is None:
            identifier = str(uuid4())
        payload = aio_pika.Message(
            json.dumps(message["body"], ensure_ascii=False, allow_nan=False).encode(),
            message_id=identifier,
            delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
            headers=dict(message.get("attributes", {})),
        )
        async with self._lock:
            channel = await self._main_channel()
            await self._declare(channel)
            destination = self.name
            if (delay := message.get("delaySeconds", 0)) > 0:
                milliseconds = int(delay * 1000 + 0.5)
                destination = f"{self.name}.delay.{milliseconds}"
                await channel.declare_queue(
                    destination,
                    durable=True,
                    arguments={
                        "x-message-ttl": milliseconds,
                        "x-dead-letter-exchange": "",
                        "x-dead-letter-routing-key": self.name,
                    },
                    robust=False,
                )
            await channel.default_exchange.publish(payload, routing_key=destination)
        return identifier

    async def send_batch(self, messages: Sequence[QueueMessage[object]]) -> list[str]:
        return [await self.send(message) for message in messages]

    async def receive(
        self, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]:
        messages = []
        async with self._lock:
            queue = await self._declare(await self._main_channel())
            for _ in range((options or {}).get("maxMessages", 10)):
                message = await queue.get(fail=False)
                if message is None:
                    break
                messages.append(_Delivery(message).received())
        return messages

    def subscribe(
        self, handler: MessageHandler, options: ReceiveOptions | None = None
    ) -> Callable[[], None]:
        if self._closed:
            raise RuntimeError(f"RabbitMQ queue {self.name!r} is closed.")
        stopped = asyncio.Event()
        prefetch = (options or {}).get("maxMessages", self._provider.prefetch)
        task = asyncio.create_task(self._subscribe(handler, prefetch, stopped))
        self._subscriptions[task] = stopped

        def discard(done: asyncio.Task) -> None:
            self._subscriptions.pop(done, None)
            if not done.cancelled() and (error := done.exception()):
                logger.warning(
                    "RabbitMQ subscriber stopped after %s.", type(error).__name__
                )

        task.add_done_callback(discard)
        return stopped.set

    async def _subscribe(
        self, handler: MessageHandler, prefetch: int, stopped: asyncio.Event
    ) -> None:
        async def consume(message: AbstractIncomingMessage) -> None:
            delivery = _Delivery(message)
            try:
                await handler(delivery.received())
            except Exception:  # noqa: BLE001 - apply retry policy without exposing callback data
                logger.warning("RabbitMQ subscriber could not process a message.")
                await delivery.settle(
                    acknowledge=False, requeue=not message.redelivered
                )
            else:
                await delivery.ack()

        retry = 1
        while not stopped.is_set():
            channel = None
            try:
                channel = await self._provider._channel()
                if prefetch > 0:
                    await channel.set_qos(prefetch_count=prefetch)
                queue = await channel.declare_queue(
                    self.name, durable=True, arguments=self._arguments
                )
                if stopped.is_set():
                    return
                await queue.consume(consume)
                await stopped.wait()
            except (AMQPException, ConnectionError, OSError):
                logger.warning("RabbitMQ subscriber could not connect. Retrying.")
            finally:
                if channel is not None and not channel.is_closed:
                    await channel.close()
            if not stopped.is_set():
                try:
                    await asyncio.wait_for(stopped.wait(), timeout=retry)
                except TimeoutError:
                    retry = min(30, retry * 2)

    async def size(self) -> int:
        async with self._lock:
            queue = await self._declare(await self._main_channel())
            return queue.declaration_result.message_count or 0

    async def purge(self) -> None:
        async with self._lock:
            queue = await self._declare(await self._main_channel())
            await queue.purge()

    async def _delete(self) -> None:
        await self._stop_subscriptions()
        async with self._lock:
            queue = await self._declare(await self._main_channel())
            await queue.delete(if_unused=False, if_empty=False)

    async def _stop_subscriptions(self) -> None:
        snapshot = dict(self._subscriptions)
        for stopped in snapshot.values():
            stopped.set()
        await asyncio.gather(*snapshot, return_exceptions=True)

    async def close(self) -> None:
        self._closed = True
        await self._stop_subscriptions()
        async with self._lock:
            if self._channel is not None:
                await self._channel.close()
                self._channel = None


class RabbitMQQueues:
    """Open a shared robust AMQP connection lazily and use per-queue channels."""

    secret_definitions = (
        SecretDefinition(
            "RABBITMQ_URL", "AMQP connection URL of your RabbitMQ instance."
        ),
    )

    def __init__(
        self, url: str | None = None, *, prefetch: int = 0, timeout: float = 3
    ) -> None:
        self._url = url
        self.prefetch = prefetch
        self._timeout = timeout
        self._connection = None
        self._queues: dict[str, RabbitMQQueue] = {}
        self._lock = asyncio.Lock()

    @classmethod
    def from_environment(cls) -> "RabbitMQQueues":
        return cls(os.environ.get("RABBITMQ_URL"))

    async def _channel(self) -> AbstractRobustChannel:
        try:
            async with asyncio.timeout(self._timeout):
                async with self._lock:
                    if self._connection is None or self._connection.is_closed:
                        options = (
                            {}
                            if self._url
                            else {
                                "host": os.environ.get("RABBITMQ_HOST", "localhost"),
                                "port": int(os.environ.get("RABBITMQ_PORT", "5672")),
                                "login": os.environ.get("RABBITMQ_USER", "guest"),
                                "password": os.environ.get(
                                    "RABBITMQ_PASSWORD", "guest"
                                ),
                                "virtualhost": os.environ.get(
                                    "RABBITMQ_VHOST", "/"
                                ).removeprefix("/")
                                or "/",
                            }
                        )
                        connection = aio_pika.RobustConnection(
                            make_url(self._url, **options)
                        )
                        try:
                            await connection.connect(timeout=self._timeout)
                        except BaseException:
                            await connection.close()
                            raise
                        self._connection = connection
                    return await self._connection.channel()
        except (AMQPException, OSError):
            raise ConnectionError(
                "RabbitMQ is unavailable. Check RABBITMQ_URL or connection settings."
            ) from None

    def queue(self, name: str) -> RabbitMQQueue:
        if name not in self._queues:
            self._queues[name] = RabbitMQQueue(name, self)
        return self._queues[name]

    async def create_queue(
        self, name: str, options: QueueCreateOptions | None = None
    ) -> RabbitMQQueue:
        queue = self.queue(name)
        await queue._create(options or {})
        return queue

    async def list_queues(self) -> list[str]:
        return list(self._queues)

    async def delete_queue(self, name: str) -> None:
        queue = self.queue(name)
        await queue._delete()
        self._queues.pop(name, None)
        await queue.close()

    async def ping(self) -> None:
        async with asyncio.timeout(self._timeout):
            channel = await self._channel()
            try:
                await channel.declare_queue(
                    exclusive=True, auto_delete=True, robust=False
                )
            finally:
                await channel.close()

    async def close(self) -> None:
        queues = list(self._queues.values())
        self._queues.clear()
        try:
            await asyncio.gather(*(queue.close() for queue in queues))
        finally:
            async with self._lock:
                if self._connection is not None:
                    await self._connection.close()
                    self._connection = None
