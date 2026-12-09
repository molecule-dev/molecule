"""Test-helper behavior and portable provider doubles."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest

from molecule_api.cache import CacheOptions, CacheProvider
from molecule_api.database import Database, QueryResult
from molecule_api.emails import Address, EmailMessage, EmailTransport
from molecule_api.logger import Logger
from molecule_api.queue import QueueProvider
from molecule_api.testing import (
    create_deferred,
    create_device_fixture,
    create_many,
    create_mock_cache,
    create_mock_database,
    create_mock_email,
    create_mock_logger,
    create_mock_queue,
    create_session_fixture,
    create_spy,
    create_user_fixture,
    expect_throws,
    random_email,
    random_string,
    random_uuid,
    wait_for,
)


def test_fixture_factories_keep_explicit_values_and_links():
    user = create_user_fixture(username="Ada", name="Ada Example")
    device = create_device_fixture(userId=user["id"], platform="ios")
    session = create_session_fixture(userId=user["id"], deviceId=device["id"])
    assert (
        user["email"].endswith("@test.molecule.dev")
        and user["createdAt"] == user["updatedAt"]
    )
    assert (
        user["username"] == "Ada"
        and user["name"] == "Ada Example"
        and device["platform"] == "ios"
    )
    assert session["deviceId"] == device["id"] and session["token"].startswith(
        "test_token_"
    )
    expiry = datetime.fromisoformat(session["expiresAt"])
    assert abs(expiry - datetime.now(UTC) - timedelta(days=7)) < timedelta(seconds=1)
    assert UUID(random_uuid()).version == 4
    assert len(random_string()) == 10 and random_string(25).isalnum()
    assert random_email().endswith("@test.molecule.dev")
    assert [
        fixture["username"]
        for fixture in create_many(
            lambda index: create_user_fixture(username=str(index)), 3
        )
    ] == ["0", "1", "2"]


async def test_async_helpers_timeout_deferred_errors_and_throwing_spy():
    calls = create_spy(lambda number: number * 2)
    assert calls(4) == 8 and calls.call_count == 1 and calls.calls[0].args == (4,)
    calls.reset()
    assert calls.call_count == 0

    def fail():
        raise ValueError("fixture failure")

    spy = create_spy(fail)
    assert str(await expect_throws(spy, ValueError)) == "fixture failure"
    assert spy.call_count == 1 and spy.calls[0].result is None
    with pytest.raises(AssertionError, match="Expected TypeError"):
        await expect_throws(spy, TypeError)
    with pytest.raises(AssertionError, match="Expected function to throw"):
        await expect_throws(lambda: "completed")
    deferred = create_deferred()
    deferred.resolve("one result")
    deferred.resolve("ignored second result")
    assert await deferred.promise == "one result"
    rejected = create_deferred()
    rejected.reject(ValueError("deferred fixture"))
    assert (
        str(await expect_throws(lambda: rejected.promise, ValueError))
        == "deferred fixture"
    )
    countdown = iter((False, True))
    await wait_for(lambda: next(countdown), {"timeout": 10, "interval": 1})
    with pytest.raises(TimeoutError):
        await wait_for(lambda: False, {"timeout": 1, "interval": 1})


async def test_database_cache_email_log_and_queue_doubles():
    database, cache, email, logger, queues = (
        create_mock_database(),
        create_mock_cache(),
        create_mock_email(),
        create_mock_logger(),
        create_mock_queue(),
    )
    for mock, protocol in (
        (database, Database),
        (cache, CacheProvider),
        (email, EmailTransport),
        (logger, Logger),
        (queues, QueueProvider),
    ):
        assert isinstance(mock, protocol)
    database.set_query_result(QueryResult([{"value": "default"}], 1))
    database.set_query_result_once(QueryResult([{"value": "first"}], 1))
    assert (await database.query("SELECT $1", (1,))).rows == [{"value": "first"}]
    async with database.connect() as connection:
        assert (await connection.query("SELECT $1", (2,))).rows == [
            {"value": "default"}
        ]
    async with database.transaction() as transaction:
        assert (await transaction.query("SELECT $1", (3,))).rows == [
            {"value": "default"}
        ]
    assert [query.values for query in database.queries] == [(1,), (2,), (3,)]
    database.reset()
    assert database.queries == [] and (await database.query("SELECT 1")).rows == []

    await cache.set_many(
        [("null", None), ("number", 7)], CacheOptions(tags=("fixture",))
    )
    assert await cache.get_many(["null", "number", "missing"]) == {
        "null": None,
        "number": 7,
    }
    assert (
        await cache.has("null") and await cache.delete_many(["missing", "number"]) == 1
    )
    await cache.invalidate_tag("fixture")
    assert cache.store == {}

    failure = RuntimeError("synthetic mail failure")
    email.fail_next(failure)
    letter = EmailMessage(
        "fixture@example.test",
        [Address("one@example.test"), "two@example.test"],
        "Fixture",
    )
    assert await expect_throws(lambda: email.send_mail(letter)) is failure
    reply = await email.send_mail(letter)
    assert (
        reply.accepted == ("one@example.test", "two@example.test")
        and reply.response == "OK"
    )
    assert email.sent_messages == [letter]
    email.reset()
    assert email.sent_messages == []

    logger.set_level("error")
    logger.debug("fixture message %d", 123)
    assert logger.get_level() == "trace"
    assert logger.get_logs_by_level("debug")[0].args == (123,)
    logger.reset()
    assert logger.logs == []

    queue = await queues.create_queue("fixture")
    delivered = create_deferred()

    async def subscriber(message):
        delivered.resolve(message.body)

    unsubscribe = queue.subscribe(subscriber)
    await queue.send({"id": "first", "body": "fixture message"})
    assert await delivered.promise == "fixture message"
    unsubscribe()
    await queue.send_batch([{"id": "second", "body": 2}, {"id": "third", "body": 3}])
    [entry] = await queue.receive({"maxMessages": 1})
    assert entry.id == "first" and entry.receipt_handle == "first"
    await entry.nack()
    assert await queue.size() == 3
    await entry.ack()
    assert await queue.size() == 2
    await queue.purge()
    assert await queue.receive() == []
    assert await queues.list_queues() == ["fixture"]
    await queues.delete_queue("fixture")
    assert queues.queues == {}
