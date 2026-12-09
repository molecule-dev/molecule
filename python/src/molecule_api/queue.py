"""Provider-independent queues, messages, and delivery settlement."""

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "queue"
type MessageAttribute = str | int | float | bool


class QueueMessage[T](TypedDict):
    body: T
    id: NotRequired[str]
    delaySeconds: NotRequired[float]
    attributes: NotRequired[Mapping[str, MessageAttribute]]
    groupId: NotRequired[str]
    deduplicationId: NotRequired[str]


@dataclass(frozen=True)
class ReceivedMessage[T]:
    id: str
    body: T = field(repr=False)
    receipt_handle: str = field(repr=False)
    _ack: Callable[[], Awaitable[None]] = field(repr=False)
    _nack: Callable[[], Awaitable[None]] | None = field(default=None, repr=False)
    attributes: Mapping[str, MessageAttribute] | None = field(default=None, repr=False)
    receive_count: int | None = None
    sent_timestamp: datetime | None = None

    async def ack(self) -> None:
        await self._ack()

    async def nack(self) -> None:
        if self._nack is not None:
            await self._nack()


class ReceiveOptions(TypedDict, total=False):
    maxMessages: int
    visibilityTimeout: float
    waitTimeSeconds: float


class DeadLetterQueue(TypedDict):
    name: str
    maxReceiveCount: int


class QueueCreateOptions(TypedDict, total=False):
    fifo: bool
    visibilityTimeout: float
    messageRetentionSeconds: float
    maxMessageSize: int
    deadLetterQueue: DeadLetterQueue


type MessageHandler = Callable[[ReceivedMessage[object]], Awaitable[None]]


@runtime_checkable
class Queue(Protocol):
    @property
    def name(self) -> str: ...
    async def send(self, message: QueueMessage[object]) -> str: ...
    async def receive(
        self, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]: ...
    def subscribe(
        self, handler: MessageHandler, options: ReceiveOptions | None = None
    ) -> Callable[[], None]: ...


@runtime_checkable
class QueueProvider(Protocol):
    def queue(self, name: str) -> Queue: ...


class Queues:
    """Resolve named queues through the active provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: QueueProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> QueueProvider:
        return self.bonds.require(BOND_TYPE, as_type=QueueProvider)

    def queue(self, name: str) -> Queue:
        return self.get_provider().queue(name)

    async def send(self, queue_name: str, message: QueueMessage[object]) -> str:
        return await self.queue(queue_name).send(message)

    async def receive(
        self, queue_name: str, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]:
        return await self.queue(queue_name).receive(options)

    def subscribe(
        self,
        queue_name: str,
        handler: MessageHandler,
        options: ReceiveOptions | None = None,
    ) -> Callable[[], None]:
        return self.queue(queue_name).subscribe(handler, options)
