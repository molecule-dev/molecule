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
