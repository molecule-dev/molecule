"""Verify provider budgets, refunds, and shared Redis admission under concurrency."""

import asyncio
import os
from uuid import uuid4

import pytest

from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.rate_limit import RateLimitOptions, RateLimitProvider


async def test_fixed_window_expiry_refund_and_bounded_admission():
    now = [1000.0]
    provider = MemoryRateLimit(
        RateLimitOptions(1000, 3), capacity=1, clock=lambda: now[0]
    )
    assert isinstance(provider, RateLimitProvider)
    assert (await provider.consume("first", 2)).remaining == 1
    assert not (await provider.consume("first", 2)).allowed
    assert (await provider.check("first")).remaining == 1
    assert (await provider.consume("second")).retry_after == 1
    await provider.refund("first", 2)
    assert (await provider.check("first")).remaining == 3
    assert (await provider.consume("second", window_ms=1000, maximum=1)).allowed
    assert not (await provider.consume("second", maximum=1)).allowed
    assert await provider.get_remaining("second") == 2
    now[0] += 1
    assert (await provider.consume("fresh")).allowed
    with pytest.raises(ValueError):
        await provider.consume("fresh", 0)
    with pytest.raises(ValueError):
        await provider.consume("fresh", window_ms=0)


async def test_redis_rate_limit_admits_only_the_shared_budget():
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip(
            "MOLECULE_TEST_REDIS_URL is required for live rate-limit conformance"
        )
    from molecule_api.bonds.redis_rate_limit import RedisRateLimit

    first, second = RedisRateLimit.from_url(url), RedisRateLimit.from_url(url)
    scope = f"rate-limit-parity:{uuid4().hex}:"
    options = RateLimitOptions(60000, 7, scope)
    for limiter in (first, second):
        limiter.configure(options)
    try:
        results = await asyncio.gather(
            *(client.consume("token") for client in (first, second) * 20)
        )
        assert sum(result.allowed for result in results) == 7
        assert (await second.check("token")).remaining == 0
        await first.refund("token", 2)
        assert await second.get_remaining("token") == 2
        await second.refund("token", 0)
        assert await first.get_remaining("token") == 2
        assert (await first.consume("token", maximum=9)).remaining == 3
        assert await second.get_remaining("token") == 1
    finally:
        await first.reset("token")
        await first.close()
        await second.close()


async def test_redis_rate_limiter_reports_an_outage_without_revealing_keys():
    from redis.asyncio import Redis

    from molecule_api.bonds.redis_rate_limit import RedisRateLimit

    client = Redis.from_url("redis://127.0.0.1:1", socket_connect_timeout=0.1)
    default = RedisRateLimit(client)
    available = RedisRateLimit(client, fail_open=True)
    try:
        assert not (await default.consume("key", maximum=2)).allowed
        assert (await available.consume("key", maximum=2)).remaining == 1
    finally:
        await default.close()
