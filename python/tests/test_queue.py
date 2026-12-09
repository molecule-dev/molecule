"""Check queue access, message settlement, and both local queue providers."""

import asyncio
import json
import os
import subprocess
from datetime import UTC
from pathlib import Path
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
    name = f"codex-test-py-{uuid4().hex}"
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



async def _original_queue(steps, **fixture):
    script = """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { resolve } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const fixture = JSON.parse(readFileSync(0, 'utf8'));
        const root = pathToFileURL(process.cwd() + '/');
        const packages = {
          '@molecule/api-bond': 'infrastructure/bond',
          '@molecule/api-secrets': 'core/secrets',
          '@molecule/api-i18n': 'core/i18n',
          '@molecule/api-proxy-agent': 'utilities/proxy-agent',
        };
        registerHooks({
          resolve(name, context, next) {
            if (Object.hasOwn(fixture.external, name)) {
              return next(name, {...context, parentURL: pathToFileURL(resolve(fixture.external[name], 'package.json')).href});
            }
            if (Object.hasOwn(packages, name)) {
              return next(new URL('packages/api/' + packages[name] + '/src/index.ts', root).href, context);
            }
            if (name.startsWith('.') && name.endsWith('.js') &&
                context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
            return next(name, context);
          },
        });
    """ + steps
    run = await asyncio.to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", script],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps(fixture),
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
    )
    return json.loads(run.stdout)


async def test_original_redis_bond_consumes_and_produces_on_live_broker():
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    dependencies = os.getenv("MOLECULE_TEST_REDIS_QUEUE_JS_DIR")
    if not url or not dependencies:
        pytest.skip("Live Redis and the pinned Node BullMQ client are required")
    from molecule_api.bonds.redis_queue import RedisQueues

    prefix = f"queue-cross-runtime:{uuid4().hex}"
    private = uuid4().hex
    provider = RedisQueues(url, prefix=prefix)
    name = "shared"
    script = """
        const { url, prefix, name, action, privateValue } = fixture;
        const { Queue } = await import('bullmq');
        const { createProvider } = await import('./packages/api/bonds/queue/redis/src/provider.ts');
        const provider = createProvider({url, prefix});
        const snapshot = ({id, body, attributes, receiveCount, receiptHandle, sentTimestamp}) =>
          ({id, body, attributes: attributes ?? null, receiveCount, receiptHandle, timestamp: sentTimestamp instanceof Date});
        try {
          await provider.ping();
          const queue = await provider.createQueue(name);
          if (action === 'peek') {
            const empty = await queue.receive({maxMessages: 0});
            const [incoming] = await queue.receive({maxMessages: 1});
            await incoming.nack();
            const [unchanged] = await queue.receive({maxMessages: 1});
            await unchanged.ack();
            const added = await queue.sendBatch([
              {id: 'node-message', body: {origin: 'node'}, attributes: {count: 2}},
            ]);
            const duplicate = await queue.send({body: 'ignored', deduplicationId: 'node-message'});
            const raw = new Queue(name, {connection: {url}, prefix});
            try {
              await raw.add('legacy', {old: true}, {jobId: 'legacy-node'});
            } finally {
              await raw.close();
            }
            console.log(JSON.stringify({
              empty, incoming: snapshot(incoming), unchanged: snapshot(unchanged), added,
              duplicate, size: await queue.size(), queues: await provider.listQueues(),
            }));
          } else {
            const deliveries = [];
            const raw = new Queue(name, {connection: {url}, prefix});
            let stop;
            let timer;
            try {
              await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('Worker retry did not complete')), 8000);
                stop = queue.subscribe(async (message) => {
                  deliveries.push(snapshot(message));
                  if (message.receiveCount === 1) throw new Error(privateValue);
                  if (message.receiveCount === 2) {
                    const firstFailure = await raw.getJob('python-worker');
                    if (firstFailure?.failedReason !== 'The Redis queue subscriber failed.') {
                      reject(new Error('BullMQ exposed the subscriber diagnostic'));
                      return;
                    }
                    await message.nack();
                  } else {
                    await message.ack();
                    resolve();
                  }
                });
              });
            } finally {
              clearTimeout(timer);
              stop?.();
              await raw.close();
            }
            console.log(JSON.stringify(deliveries));
          }
        } finally {
          await provider.close();
        }
    """

    async def original(action):
        return await _original_queue(
            script, url=url, prefix=prefix, name=name, action=action,
            privateValue=private, external={"bullmq": dependencies},
        )

    queue = await provider.create_queue(name)
    try:
        assert await queue.send({
            "id": "python-message", "body": {"origin": "python"}, "attributes": {"active": True}
        }) == "python-message"
        direct = await original("peek")
        expected = {
            "id": "python-message",
            "body": {"origin": "python"},
            "attributes": {"active": True},
            "receiveCount": 1,
            "receiptHandle": "python-message",
            "timestamp": True,
        }
        assert direct == {
            "empty": [], "incoming": expected, "unchanged": expected,
            "added": ["node-message"], "duplicate": "node-message", "size": 2, "queues": [name],
        }
        received = {message.id: message for message in await queue.receive()}
        assert set(received) == {"node-message", "legacy-node"}
        assert received["node-message"].body == {"origin": "node"}
        assert received["node-message"].attributes == {"count": 2}
        assert received["legacy-node"].body == {"old": True}
        assert received["legacy-node"].attributes is None
        for message in received.values():
            await message.ack()

        await queue.send({"id": "python-worker", "body": "retry", "attributes": {"kind": "example"}})
        deliveries = await original("worker")
        assert deliveries == [
            {
                "id": "python-worker", "body": "retry", "attributes": {"kind": "example"},
                "receiveCount": count, "receiptHandle": "python-worker", "timestamp": True,
            }
            for count in (1, 2, 3)
        ]
        assert await queue.size() == 0
    finally:
        await provider.delete_queue(name)
        await provider.close()



async def test_original_rabbitmq_bond_delivers_across_runtimes():
    url = os.getenv("MOLECULE_TEST_RABBITMQ_URL")
    dependencies = os.getenv("MOLECULE_TEST_RABBITMQ_JS_DIR")
    if not url or not dependencies:
        pytest.skip("Live RabbitMQ and pinned amqplib are required")
    import aio_pika

    from molecule_api.bonds.rabbitmq_queue import RabbitMQQueues

    provider = RabbitMQQueues(url)
    name = f"cross-runtime-{uuid4().hex}"
    dead = f"{name}-dead"
    options = {"deadLetterQueue": {"name": dead, "maxReceiveCount": 2}}
    dlq = await provider.create_queue(dead)
    queue = await provider.create_queue(name, options)
    script = """
        const { url, name, dead, options, action } = fixture;
        const { createProvider } = await import('./packages/api/bonds/queue/rabbitmq/src/provider.ts');
        const provider = await createProvider({url});
        const fields = ({id, body, attributes, receiveCount, receiptHandle}) =>
          ({id, body, attributes: attributes ?? {}, receiveCount, receiptHandle});
        async function take(queue) {
          for (let attempts = 0; attempts < 100; attempts++) {
            const [message] = await queue.receive({maxMessages: 1});
            if (message) return message;
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          throw new Error('No RabbitMQ delivery before timeout');
        }
        try {
          await provider.ping();
          const dlq = await provider.createQueue(dead);
          const queue = await provider.createQueue(name, options);
          if (action === 'manual') {
            const first = await take(queue);
            await first.nack();
            await first.ack();
            const retry = await take(queue);
            await retry.ack();
            await retry.ack();
            const ids = await queue.sendBatch([
              {id: 'node-delayed', body: [2], delaySeconds: 0.33},
              {id: 'node-now', body: {origin: 'node'}, attributes: {agreed: true}},
            ]);
            console.log(JSON.stringify({first: fields(first), retry: fields(retry), ids}));
          } else {
            const attempts = [];
            const stop = queue.subscribe(async (message) => {
              attempts.push(message.id);
              throw new Error('Fixture delivery declined');
            }, {maxMessages: 1});
            try {
              const message = await take(dlq);
              await message.ack();
              console.log(JSON.stringify({attempts, dead: fields(message), size: await queue.size()}));
            } finally {
              stop();
            }
          }
        } finally {
          await provider.close();
        }
    """

    async def take():
        async with asyncio.timeout(4):
            while not (messages := await queue.receive({"maxMessages": 1})):
                await asyncio.sleep(0.03)
        return messages[0]

    async def original(action):
        return await _original_queue(
            script, url=url, name=name, dead=dead, options=options,
            action=action, external={"amqplib": dependencies},
        )

    try:
        await queue.send({
            "id": "python-now", "body": {"origin": "python"}, "attributes": {"active": True}
        })
        read = await original("manual")
        assert read["ids"] == ["node-delayed", "node-now"]
        for row in (read["first"], read["retry"]):
            assert row["id"] == "python-now"
            assert row["body"] == {"origin": "python"} and row["attributes"] == {"active": True}
        assert read["first"]["receiptHandle"] != read["retry"]["receiptHandle"]

        one, two = await take(), await take()
        assert one.id == "node-now" and one.body == {"origin": "node"}
        assert one.attributes == {"agreed": True}
        assert two.id == "node-delayed" and two.body == [2]
        await one.ack()
        await two.ack()

        await queue.send({"id": "python-poison", "body": None})
        rejected = await original("consumer")
        assert rejected["attempts"] == ["python-poison", "python-poison"]
        assert rejected["dead"]["id"] == "python-poison" and rejected["dead"]["body"] is None
        assert rejected["size"] == await queue.size() == await dlq.size() == 0
    finally:
        await provider.delete_queue(name)
        await provider.delete_queue(dead)
        await provider.close()
        async with await aio_pika.connect(url) as connection:
            cleanup = await connection.channel()
            await cleanup.queue_delete(f"{name}.delay.330", if_unused=False, if_empty=False)



async def test_original_sqs_bond_delivers_across_runtimes(monkeypatch):
    endpoint = os.getenv("MOLECULE_TEST_SQS_ENDPOINT")
    sdk = os.getenv("MOLECULE_TEST_SQS_JS_DIR")
    proxy_dependencies = os.getenv("MOLECULE_TEST_SQS_PROXY_JS_DIR")
    if not endpoint or not sdk or not proxy_dependencies:
        pytest.skip("The local SQS broker and pinned AWS SDK are required")
    from molecule_api.bonds.sqs_queue import SQSQueues

    access_key, secret_key = uuid4().hex, uuid4().hex
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", access_key)
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", secret_key)
    monkeypatch.delenv("AWS_SESSION_TOKEN", raising=False)
    monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
    monkeypatch.setenv("SQS_ENDPOINT", endpoint)
    provider = SQSQueues.from_environment()
    name = f"codex-test-py-{uuid4().hex}"
    fifo = f"{name}-group.fifo"
    queue = await provider.create_queue(name, {"visibilityTimeout": 0})
    script = """
        const { endpoint, name, fifo, accessKeyId, secretAccessKey } = fixture;
        const { createProvider } = await import('./packages/api/bonds/queue/sqs/src/provider.ts');
        const provider = createProvider({endpoint, accessKeyId, secretAccessKey, region: 'us-east-1'});
        const fields = ({id, body, attributes, receiveCount, receiptHandle}) =>
          ({id, body, attributes, receiveCount, receiptHandle});
        try {
          const queue = await provider.createQueue(name, {visibilityTimeout: 0});
          const empty = await queue.receive({maxMessages: 0});
          const receive = {maxMessages: 1, visibilityTimeout: 10, waitTimeSeconds: 1};
          const [first] = await queue.receive(receive);
          await first.nack();
          await first.ack();
          const [second] = await queue.receive(receive);
          await Promise.all([second.ack(), second.ack()]);
          const batch = await queue.sendBatch(
            Array.from({length: 12}, (_, index) => ({body: {index}, attributes: {count: index}})),
          );
          const group = await provider.createQueue(fifo, {fifo: true});
          await group.send({body: 'first', groupId: 'ordered', deduplicationId: 'same'});
          await group.send({body: 'duplicate', groupId: 'ordered', deduplicationId: 'same'});
          console.log(JSON.stringify({empty, first: fields(first), second: fields(second), batch}));
        } finally {
          await provider.close();
        }
    """
    try:
        sent = await queue.send(
            {"body": {"origin": "python"}, "attributes": {"active": True, "count": 2}}
        )
        result = await _original_queue(
            script,
            endpoint=endpoint, name=name, fifo=fifo,
            accessKeyId=access_key, secretAccessKey=secret_key,
            external={
                "@aws-sdk/client-sqs": sdk,
                "http-proxy-agent": proxy_dependencies,
                "https-proxy-agent": proxy_dependencies,
                "proxy-from-env": proxy_dependencies,
            },
        )
        assert result["empty"] == []
        for count, message in enumerate((result["first"], result["second"]), start=1):
            assert message["id"] == sent and message["body"] == {"origin": "python"}
            assert message["attributes"] == {"active": "true", "count": "2"}
            assert message["receiveCount"] == count
        assert result["first"]["receiptHandle"] != result["second"]["receiptHandle"]

        identifiers = set(result["batch"])
        assert len(identifiers) == 12
        read = []
        async with asyncio.timeout(6):
            while len(read) < 12:
                messages = await queue.receive({"visibilityTimeout": 10, "waitTimeSeconds": 1})
                for message in messages:
                    assert message.id in identifiers
                    assert message.attributes == {"count": str(message.body["index"])}
                    read.append(message.body["index"])
                    await message.ack()
        assert sorted(read) == list(range(12))

        group = provider.queue(fifo)
        [message] = await group.receive({"maxMessages": 1, "waitTimeSeconds": 1})
        assert message.body == "first"
        await message.ack()
        assert await group.receive({"waitTimeSeconds": 1}) == []
    finally:
        try:
            known = await provider.list_queues()
            for owned in (fifo, name):
                if owned in known:
                    await provider.delete_queue(owned)
        finally:
            await provider.close()
