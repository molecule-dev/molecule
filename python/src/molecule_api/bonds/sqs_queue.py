"""AWS SQS queues with lazy URL lookup and idempotent delivery settlement."""

import asyncio
import json
import logging
import os
from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, datetime
from math import trunc
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from molecule_api.queue import (
    MessageHandler,
    QueueCreateOptions,
    QueueMessage,
    ReceivedMessage,
    ReceiveOptions,
)
from molecule_api.secrets import SecretDefinition

logger = logging.getLogger(__name__)
_QUEUE_NOT_FOUND = {"QueueDoesNotExist", "AWS.SimpleQueueService.NonExistentQueue"}


def _encoded(message: QueueMessage[object], url: str) -> dict:
    fields = {
        "MessageBody": json.dumps(message["body"], ensure_ascii=False, allow_nan=False)
    }
    if "attributes" in message:
        attributes = {}
        for key, value in message["attributes"].items():
            if isinstance(value, bool):
                attributes[key] = {
                    "DataType": "String",
                    "StringValue": "true" if value else "false",
                }
            else:
                attributes[key] = {
                    "DataType": "Number"
                    if isinstance(value, (int, float))
                    else "String",
                    "StringValue": str(value),
                }
        fields["MessageAttributes"] = attributes
    if "delaySeconds" in message:
        fields["DelaySeconds"] = trunc(message["delaySeconds"])
    if "groupId" in message:
        fields["MessageGroupId"] = message["groupId"]
    if "deduplicationId" in message:
        fields["MessageDeduplicationId"] = message["deduplicationId"]
    elif url.endswith(".fifo"):
        fields["MessageDeduplicationId"] = message.get("id") or str(uuid4())
    return fields


class SQSQueue:
    """Resolve one logical queue to SQS on its first operation."""

    def __init__(self, name: str, provider: "SQSQueues") -> None:
        self.name = name
        self._provider = provider
        self._subscriptions: dict[asyncio.Task, asyncio.Event] = {}
        self._closed = False

    async def _url(self) -> str:
        if self._closed:
            raise RuntimeError(f"SQS queue {self.name!r} is closed.")
        return await self._provider._get_url(self.name)

    async def _invoke(self, operation: str, **fields: object) -> dict:
        url = await self._url()
        return await self._provider._execute(operation, QueueUrl=url, **fields)

    async def send(self, message: QueueMessage[object]) -> str:
        url = await self._url()
        result = await self._provider._execute(
            "send_message", QueueUrl=url, **_encoded(message, url)
        )
        return result.get("MessageId") or message.get("id") or str(uuid4())

    async def send_batch(self, messages: Sequence[QueueMessage[object]]) -> list[str]:
        if not messages:
            return []
        url = await self._url()
        ids = []
        for start in range(0, len(messages), 10):
            entries = [
                {"Id": str(index), **_encoded(message, url)}
                for index, message in enumerate(
                    messages[start : start + 10], start=start
                )
            ]
            result = await self._provider._execute(
                "send_message_batch", QueueUrl=url, Entries=entries
            )
            ids.extend(
                item.get("MessageId") or item["Id"]
                for item in result.get("Successful", [])
            )
        return ids

    def _received(
        self, message: Mapping[str, object], url: str
    ) -> ReceivedMessage[object]:
        raw_body = message.get("Body", "{}")
        try:
            body = json.loads(raw_body)
        except ValueError:
            body = raw_body
        receipt = message.get("ReceiptHandle", "")
        raw_attributes = message.get("MessageAttributes")
        attributes = (
            {
                name: value.get("StringValue", "")
                for name, value in raw_attributes.items()
            }
            if raw_attributes is not None
            else None
        )
        metrics = message.get("Attributes", {})
        sent = metrics.get("SentTimestamp")
        received = int(metrics.get("ApproximateReceiveCount", "1"))
        settled = False
        lock = asyncio.Lock()

        async def settle(operation: str, **fields: object) -> None:
            nonlocal settled
            async with lock:
                if settled:
                    return
                await self._provider._execute(
                    operation, QueueUrl=url, ReceiptHandle=receipt, **fields
                )
                settled = True

        async def ack() -> None:
            await settle("delete_message")

        async def nack() -> None:
            await settle("change_message_visibility", VisibilityTimeout=0)

        return ReceivedMessage(
            id=message.get("MessageId", ""),
            body=body,
            receipt_handle=receipt,
            attributes=attributes,
            receive_count=received,
            sent_timestamp=datetime.fromtimestamp(int(sent) / 1000, UTC)
            if sent
            else None,
            _ack=ack,
            _nack=nack,
        )

    async def receive(
        self, options: ReceiveOptions | None = None
    ) -> list[ReceivedMessage[object]]:
        options = options or {}
        limit = min(10, options.get("maxMessages", 10))
        if limit <= 0:
            return []
        url = await self._url()
        visibility = (
            {"VisibilityTimeout": trunc(options["visibilityTimeout"])}
            if "visibilityTimeout" in options
            else {}
        )
        result = await self._provider._execute(
            "receive_message",
            QueueUrl=url,
            MaxNumberOfMessages=limit,
            WaitTimeSeconds=trunc(options.get("waitTimeSeconds", 0)),
            MessageAttributeNames=["All"],
            MessageSystemAttributeNames=["All"],
            **visibility,
        )
        return [self._received(message, url) for message in result.get("Messages", [])]

    def subscribe(
        self, handler: MessageHandler, options: ReceiveOptions | None = None
    ) -> Callable[[], None]:
        if self._closed:
            raise RuntimeError(f"SQS queue {self.name!r} is closed.")
        stopped = asyncio.Event()
        polling: ReceiveOptions = {"waitTimeSeconds": 20, **(options or {})}
        task = asyncio.create_task(self._poll(handler, polling, stopped))
        self._subscriptions[task] = stopped
        task.add_done_callback(
            lambda completed: self._subscriptions.pop(completed, None)
        )
        return stopped.set

    async def _poll(
        self, handler: MessageHandler, options: ReceiveOptions, stopped: asyncio.Event
    ) -> None:
        while not stopped.is_set():
            try:
                messages = await self.receive(options)
            except (BotoCoreError, ClientError, RuntimeError) as error:
                logger.warning(
                    "SQS polling failed (%s). Retrying.", type(error).__name__
                )
                try:
                    await asyncio.wait_for(stopped.wait(), timeout=5)
                except TimeoutError:
                    continue
                return
            for message in messages:
                if stopped.is_set():
                    return
                try:
                    await handler(message)
                    await message.ack()
                except Exception:  # noqa: BLE001 - failures leave the message to reappear after its visibility timeout
                    logger.warning("SQS subscriber could not process a message.")

    async def size(self) -> int:
        result = await self._invoke(
            "get_queue_attributes", AttributeNames=["ApproximateNumberOfMessages"]
        )
        return int(result.get("Attributes", {}).get("ApproximateNumberOfMessages", "0"))

    async def purge(self) -> None:
        await self._invoke("purge_queue")

    async def close(self) -> None:
        self._closed = True
        subscribers = dict(self._subscriptions)
        for stopped in subscribers.values():
            stopped.set()
        await asyncio.gather(
            *(task for task in subscribers if task is not asyncio.current_task()),
            return_exceptions=True,
        )


class SQSQueues:
    """Resolve named queues and use boto3's standard AWS credential chain."""

    secret_definitions = (
        SecretDefinition(
            "AWS_REGION", "The region that hosts the SQS queues.", default="us-east-1"
        ),
        SecretDefinition(
            "AWS_ACCESS_KEY_ID",
            "Access key for an IAM principal with SQS permissions.",
            required=False,
        ),
        SecretDefinition(
            "AWS_SECRET_ACCESS_KEY",
            "Secret key for the SQS credentials.",
            required=False,
        ),
        SecretDefinition(
            "SQS_ENDPOINT", "Custom SQS-compatible endpoint URL.", required=False
        ),
    )

    def __init__(
        self,
        *,
        region: str = "us-east-1",
        endpoint: str | None = None,
        auto_create: bool = False,
        client=None,
    ) -> None:
        self._region = region
        self._endpoint = endpoint
        self._auto_create = auto_create
        self._client = client
        self._lock = asyncio.Lock()
        self._urls: dict[str, str] = {}
        self._queues: dict[str, SQSQueue] = {}

    @classmethod
    def from_environment(cls) -> "SQSQueues":
        return cls(
            region=os.environ.get("AWS_REGION")
            or os.environ.get("AWS_DEFAULT_REGION", "us-east-1"),
            endpoint=os.environ.get("SQS_ENDPOINT"),
        )

    async def _execute(self, operation: str, **fields: object) -> dict:
        if self._client is None:
            async with self._lock:
                if self._client is None:
                    self._client = await asyncio.to_thread(
                        boto3.client,
                        "sqs",
                        region_name=self._region,
                        endpoint_url=self._endpoint,
                        config=Config(
                            connect_timeout=3,
                            read_timeout=25,
                            retries={"max_attempts": 2, "mode": "standard"},
                        ),
                    )
        return await asyncio.to_thread(getattr(self._client, operation), **fields)

    async def _get_url(self, name: str) -> str:
        if name not in self._urls:
            try:
                result = await self._execute("get_queue_url", QueueName=name)
            except ClientError as error:
                if (
                    not self._auto_create
                    or error.response.get("Error", {}).get("Code")
                    not in _QUEUE_NOT_FOUND
                ):
                    raise
                result = await self._execute("create_queue", QueueName=name)
            self._urls[name] = result["QueueUrl"]
        return self._urls[name]

    def queue(self, name: str) -> SQSQueue:
        if name not in self._queues:
            self._queues[name] = SQSQueue(name, self)
        return self._queues[name]

    async def create_queue(
        self, name: str, options: QueueCreateOptions | None = None
    ) -> SQSQueue:
        options = options or {}
        attributes = {}
        for key, attribute in (
            ("visibilityTimeout", "VisibilityTimeout"),
            ("messageRetentionSeconds", "MessageRetentionPeriod"),
            ("maxMessageSize", "MaximumMessageSize"),
        ):
            if key in options:
                attributes[attribute] = str(trunc(options[key]))
        physical_name = name
        if options.get("fifo") or name.endswith(".fifo"):
            attributes["FifoQueue"] = "true"
            if not name.endswith(".fifo"):
                physical_name = f"{name}.fifo"
        if dead_letter := options.get("deadLetterQueue"):
            dead_letter_url = await self._get_url(dead_letter["name"])
            response = await self._execute(
                "get_queue_attributes",
                QueueUrl=dead_letter_url,
                AttributeNames=["QueueArn"],
            )
            attributes["RedrivePolicy"] = json.dumps(
                {
                    "deadLetterTargetArn": response["Attributes"]["QueueArn"],
                    "maxReceiveCount": dead_letter["maxReceiveCount"],
                }
            )
        result = await self._execute(
            "create_queue", QueueName=physical_name, Attributes=attributes
        )
        self._urls[name] = result["QueueUrl"]
        return self.queue(name)

    async def list_queues(self) -> list[str]:
        result = await self._execute("list_queues")
        return [url.rsplit("/", 1)[-1] for url in result.get("QueueUrls", [])]

    async def delete_queue(self, name: str) -> None:
        url = await self._get_url(name)
        if (queue := self._queues.pop(name, None)) is not None:
            await queue.close()
        await self._execute("delete_queue", QueueUrl=url)
        self._urls.pop(name, None)

    async def close(self) -> None:
        queues = list(self._queues.values())
        self._queues.clear()
        await asyncio.gather(*(queue.close() for queue in queues))
        if self._client is not None:
            await asyncio.to_thread(self._client.close)
            self._client = None
        self._urls.clear()
