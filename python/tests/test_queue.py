"""Check queue access, message settlement, and both local queue providers."""

import asyncio
import os
from datetime import UTC
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_queue import MemoryQueues
from molecule_api.queue import Queues


@pytest.mark.asyncio
async def test_memory_fifo_leases_and_receipt_replacement():
    provider = MemoryQueues()
    queues = Queues(BondRegistry())
    assert not queues.has_provider()
    queues.set_provider(provider)
    first = await provider.create_queue("example", {"fifo": True})
    assert queues.has_provider() and queues.get_provider() is provider
    assert queues.queue("example") is first
    assert await provider.create_queue("example") is first
    assert await provider.list_queues() == ["example"]

    body = {"list": [1]}
    assert (
        await queues.send(
            "example",
            {
                "id": "first",
                "body": body,
                "groupId": "one",
                "deduplicationId": "duplicate",
                "delaySeconds": 0.04,
                "attributes": {"attempt": 1, "visible": False},
            },
        )
        == "first"
    )
    body["list"].append(2)
    assert await first.send_batch(
        [
            {"id": "ignored", "body": None, "deduplicationId": "duplicate"},
            {"id": "second", "body": 2, "groupId": "one"},
            {"id": "parallel", "body": 3, "groupId": "two"},
        ]
    ) == ["first", "second", "parallel"]
    [parallel] = await queues.receive("example")
    assert parallel.id == "parallel"
    await parallel.ack()
    assert await first.receive() == []

    [original] = await first.receive(
        {"visibilityTimeout": 0.02, "waitTimeSeconds": 0.5}
    )
    assert original.id == "first" and original.body == {"list": [1]}
    assert original.attributes == {"attempt": 1, "visible": False}
    assert original.sent_timestamp.tzinfo == UTC
    original.body["list"].append(3)
    [redelivery] = await first.receive({"waitTimeSeconds": 0.5})
    assert redelivery.id == "first" and redelivery.body == {"list": [1]}
    assert redelivery.receive_count == 2
    assert redelivery.receipt_handle != original.receipt_handle
    await original.ack()
    await original.nack()
    assert await first.size() == 2
    await redelivery.ack()
    [second] = await first.receive()
    assert second.id == "second"
    await second.ack()
    assert await first.size() == 0


@pytest.mark.asyncio
async def test_memory_subscription_retries_and_dead_letters_before_later_fifo_jobs():
    provider = MemoryQueues(handler_retry_delay=0.03)
    queue = await provider.create_queue(
        "source",
        {"fifo": True, "deadLetterQueue": {"name": "dead", "maxReceiveCount": 3}},
    )
    attempts = []
    success = asyncio.Event()

    async def consume(message):
        attempts.append((message.id, message.receive_count))
        if message.id == "next":
            success.set()
        elif message.receive_count == 1:
            await message.nack()
        else:
            raise RuntimeError("delivery callback failed")

    unsubscribe = queue.subscribe(consume)
    try:
        await queue.send_batch(
            [{"id": "retry", "body": None}, {"id": "next", "body": []}]
        )
        await asyncio.wait_for(success.wait(), timeout=1)
        assert attempts == [("retry", 1), ("retry", 2), ("retry", 3), ("next", 1)]
        assert await queue.size() == 0
        [failed] = await provider.queue("dead").receive()
        assert (
            failed.id == "retry" and failed.body is None and failed.receive_count == 1
        )
        await failed.ack()
    finally:
        unsubscribe()
        await provider.close()


@pytest.mark.asyncio
async def test_memory_retention_and_shutdown_release_long_pollers():
    provider = MemoryQueues()
    queue = await provider.create_queue(
        "ephemeral", {"messageRetentionSeconds": 0.02, "maxMessageSize": 12}
    )
    with pytest.raises(ValueError, match="message exceeds"):
        await queue.send({"body": "outside-message-size"})
    await queue.send({"body": "future", "delaySeconds": 0.2})
    assert await queue.receive({"waitTimeSeconds": 0.04}) == []
    assert await queue.size() == 0
    await queue.send({"body": "removed"})
    await queue.purge()
    pending = asyncio.create_task(queue.receive({"waitTimeSeconds": 10}))
    await asyncio.sleep(0)
    await provider.delete_queue("ephemeral")
    assert await asyncio.wait_for(pending, timeout=1) == []
    assert await provider.list_queues() == []
    with pytest.raises(RuntimeError, match="is closed"):
        await queue.send({"body": "closed"})


@pytest.mark.asyncio
async def test_redis_queue_peek_retry_and_management():
    url = os.environ.get("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_REDIS_URL is required for a live queue broker")
    from molecule_api.bonds.redis_queue import RedisQueues

    provider = RedisQueues(url, prefix=f"queue-contract:{uuid4().hex}")
    await provider.ping()
    queue = await provider.create_queue("redis-check")
    try:
        assert await queue.send_batch(
            [
                {"id": "peek", "body": {"message": 1}, "attributes": {"active": True}},
                {"id": "retry", "body": "retry", "delaySeconds": 0.1},
            ]
        ) == ["peek", "retry"]
        assert (
            await queue.send({"body": "ignored", "deduplicationId": "peek"}) == "peek"
        )
        assert await queue.size() == 2
        [peek] = await queue.receive({"maxMessages": 1, "visibilityTimeout": 5})
        assert peek.id == "peek" and peek.body == {"message": 1}
        assert peek.attributes == {"active": True}
        await peek.nack()
        [same] = await queue.receive({"maxMessages": 1})
        assert same.receipt_handle == peek.receipt_handle
        await same.ack()

        seen = []
        delivered = asyncio.Event()

        async def consume(message):
            seen.append((message.id, message.receive_count))
            if message.receive_count == 1:
                await message.nack()
            else:
                await message.ack()
                delivered.set()

        unsubscribe = queue.subscribe(consume)
        try:
            await asyncio.wait_for(delivered.wait(), timeout=5)
        finally:
            unsubscribe()
        assert seen == [("retry", 1), ("retry", 2)]

        await queue.send_batch(
            [
                {"id": "clear", "body": False},
                {"id": "later", "body": None, "delaySeconds": 99},
            ]
        )
        await queue.purge()
        assert await queue.receive() == []
    finally:
        await provider.delete_queue("redis-check")
        await provider.close()
    assert await provider.list_queues() == []


@pytest.mark.asyncio
async def test_redis_queue_connection_failure_has_actionable_private_error():
    pytest.importorskip("bullmq")
    from molecule_api.bonds.redis_queue import RedisQueues

    provider = RedisQueues("redis://127.0.0.1:1", timeout=0.1)
    try:
        with pytest.raises(ConnectionError, match="REDIS_URL"):
            await asyncio.wait_for(provider.ping(), timeout=1)
        assert await provider.list_queues() == []
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_rabbitmq_durable_delay_redelivery_and_dead_letter():
    url = os.environ.get("MOLECULE_TEST_RABBITMQ_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_RABBITMQ_URL is required for a live AMQP broker")
    import aio_pika

    from molecule_api.bonds.rabbitmq_queue import RabbitMQQueues

    provider = RabbitMQQueues(url)
    await provider.ping()
    name = f"molecule-test-{uuid4().hex}"
    dlq = await provider.create_queue(f"{name}-dead")
    queue = await provider.create_queue(
        name, {"deadLetterQueue": {"name": dlq.name, "maxReceiveCount": 2}}
    )

    async def take(target):
        async with asyncio.timeout(4):
            while not (messages := await target.receive({"maxMessages": 1})):
                await asyncio.sleep(0.03)
        return messages[0]

    try:
        assert await queue.send_batch(
            [
                {"id": "delayed", "body": [1], "delaySeconds": 0.3},
                {"id": "immediate", "body": {"y": 1}, "attributes": {"checked": True}},
            ]
        ) == ["delayed", "immediate"]
        assert await queue.size() == 1
        [immediate] = await queue.receive()
        assert immediate.body == {"y": 1} and immediate.attributes == {"checked": True}
        await immediate.nack()
        await immediate.ack()
        again = await take(queue)
        assert (
            again.id == "immediate" and again.receipt_handle != immediate.receipt_handle
        )
        await asyncio.gather(again.ack(), again.ack())
        delayed = await take(queue)
        assert delayed.id == "delayed" and delayed.body == [1]
        await delayed.ack()

        # A non-JSON native AMQP message lands in the same queue and keeps its headers.
        async with await aio_pika.connect(url) as peer:
            native = await peer.channel()
            await native.default_exchange.publish(
                aio_pika.Message(b"unencoded"), routing_key=name
            )
        raw = await take(queue)
        assert raw.body == "unencoded"
        await raw.ack()

        tries = []

        async def handler(message):
            tries.append(message.id)
            raise RuntimeError("delivery callback failed")

        stop = queue.subscribe(handler, {"maxMessages": 1})
        try:
            await queue.send({"id": "poison", "body": None})
            rejected = await take(dlq)
            assert rejected.id == "poison" and rejected.body is None
            assert tries == ["poison", "poison"]
            await rejected.ack()
        finally:
            stop()
        assert await queue.size() == 0
        await queue.purge()
        assert await provider.list_queues() == [dlq.name, name]
    finally:
        await provider.delete_queue(name)
        await provider.delete_queue(dlq.name)
        async with await aio_pika.connect(url) as peer:
            native = await peer.channel()
            await native.queue_delete(
                f"{name}.delay.300", if_unused=False, if_empty=False
            )
        await provider.close()


@pytest.mark.asyncio
async def test_rabbitmq_subscription_recovers_when_transport_closes():
    url = os.environ.get("MOLECULE_TEST_RABBITMQ_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_RABBITMQ_URL is required for a live AMQP broker")
    from molecule_api.bonds.rabbitmq_queue import RabbitMQQueues

    provider = RabbitMQQueues(url, timeout=5)
    name = f"molecule-recover-{uuid4().hex}"
    queue = await provider.create_queue(name)
    delivered = asyncio.Queue()

    async def handler(message):
        await message.ack()
        delivered.put_nowait(message.body)

    stop = queue.subscribe(handler)
    try:
        await queue.send({"body": "before"})
        assert await asyncio.wait_for(delivered.get(), timeout=4) == "before"
        connection = provider._connection
        await connection.transport.connection.close()
        await asyncio.wait_for(connection.ready(), timeout=8)
        await queue.send({"body": "after"})
        assert await asyncio.wait_for(delivered.get(), timeout=4) == "after"
    finally:
        stop()
        await provider.delete_queue(name)
        await provider.close()


@pytest.mark.asyncio
async def test_sqs_local_broker_contract_for_batch_visibility_fifo_and_redrive(
    monkeypatch,
):
    endpoint = os.environ.get("MOLECULE_TEST_SQS_ENDPOINT")
    if not endpoint:
        pytest.skip(
            "MOLECULE_TEST_SQS_ENDPOINT is required for the local emulation contract"
        )
    from botocore.exceptions import ClientError

    from molecule_api.bonds.sqs_queue import SQSQueues

    monkeypatch.setenv("AWS_ACCESS_KEY_ID", uuid4().hex)
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", uuid4().hex)
    monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setenv("SQS_ENDPOINT", endpoint)
    provider = SQSQueues.from_environment()
    name = f"molecule-sqs-{uuid4().hex}"
    source = f"{name}-standard"
    dead = f"{name}-dead"
    fifo = f"{name}-fifo"
    created = []

    async def create(queue_name, options=None):
        queue = await provider.create_queue(queue_name, options)
        created.append(queue_name)
        return queue

    async def take(target, visibility=30):
        async with asyncio.timeout(6):
            while not (
                messages := await target.receive(
                    {
                        "maxMessages": 1,
                        "waitTimeSeconds": 1,
                        "visibilityTimeout": visibility,
                    }
                )
            ):
                pass
        return messages[0]

    try:
        with pytest.raises(ClientError, match="(DoesNotExist|NonExistentQueue)"):
            await provider.queue(source).send({"body": "missing"})
        dlq = await create(dead)
        queue = await create(
            source, {"deadLetterQueue": {"name": dead, "maxReceiveCount": 2}}
        )
        assert await queue.size() == 0
        ident = await queue.send(
            {"body": {"sample": 1}, "attributes": {"n": 2, "ready": True}}
        )
        first = await take(queue)
        assert first.id == ident and first.receive_count == 1
        assert first.body == {"sample": 1} and first.attributes == {
            "n": "2",
            "ready": "true",
        }
        await first.nack()
        await first.ack()
        second = await take(queue)
        assert second.id == ident and second.receive_count == 2
        assert (
            second.receipt_handle != first.receipt_handle
            and second.sent_timestamp.tzinfo == UTC
        )
        await asyncio.gather(second.ack(), second.ack())

        bad = await queue.send({"body": "undeliverable"})
        for _ in range(2):
            concerning = await take(queue)
            assert concerning.id == bad
            await concerning.nack()
        await queue.receive({"waitTimeSeconds": 1})
        failed = await take(dlq)
        assert failed.body == "undeliverable"
        await failed.ack()

        batch = await queue.send_batch([{"body": index} for index in range(12)])
        assert len(set(batch)) == 12
        assert await queue.size() == 12
        await queue.purge()
        assert await queue.size() == 0

        grouped = await create(fifo, {"fifo": True})
        await grouped.send({"id": "same", "body": 1, "groupId": "ordered"})
        await grouped.send({"id": "same", "body": 2, "groupId": "ordered"})
        [deduplicated] = await grouped.receive()
        assert deduplicated.body == 1
        await deduplicated.ack()
        assert await grouped.receive() == []
        assert {source, dead, f"{fifo}.fifo"}.issubset(await provider.list_queues())

        received = asyncio.Queue()

        async def handler(message):
            received.put_nowait(message.body)

        stop = queue.subscribe(handler, {"maxMessages": 1, "waitTimeSeconds": 1})
        try:
            await queue.send({"body": "subscribed"})
            assert await asyncio.wait_for(received.get(), 4) == "subscribed"
        finally:
            stop()
    finally:
        try:
            for queue_name in reversed(created):
                await provider.delete_queue(queue_name)
        finally:
            await provider.close()
