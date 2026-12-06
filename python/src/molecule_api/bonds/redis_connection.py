"""Resolve shared Redis transport settings without logging credential values."""

import os
from urllib.parse import quote

from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff


def redis_url() -> str:
    url = os.environ.get("REDIS_URL")
    if url is not None:
        return url
    host = os.environ.get("REDIS_HOST", "localhost")
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = int(os.environ.get("REDIS_PORT", "6379"))
    password = os.environ.get("REDIS_PASSWORD")
    auth = f":{quote(password, safe='')}@" if password else ""
    return f"redis://{auth}{host}:{port}"


def fail_fast_redis(url: str, timeout: float) -> Redis:
    return Redis.from_url(
        url,
        decode_responses=True,
        socket_timeout=timeout,
        socket_connect_timeout=timeout,
        retry=Retry(NoBackoff(), 0),
    )
