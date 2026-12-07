"""Exercise health aggregation, transition logging, and real service probes."""

import asyncio
import json
import os
from io import StringIO
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.default_monitoring import DefaultMonitoring
from molecule_api.bonds.memory_cache import MemoryCache
from molecule_api.bonds.pino_logger import PinoLogger
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.i18n import I18n
from molecule_api.logger import Logs
from molecule_api.monitoring import (
    Monitoring,
    create_bond_check,
    create_cache_check,
    create_custom_check,
    create_database_check,
    create_http_check,
)
from molecule_api.project import from_environment


async def test_default_monitoring_parallel_checks_transitions_and_isolation():
    stream = StringIO()
    provider = DefaultMonitoring(check_timeout_ms=100)
    app = from_environment(
        SQLitePool(":memory:"),
        [],
        providers={"monitoring": provider, "logger": PinoLogger(destination=stream)},
    )
    monitoring = Monitoring(app.state.bonds)
    Logs(app.state.bonds).set_level("debug")
    assert monitoring.has_provider() and monitoring.get_provider() is provider
    assert monitoring.get_latest() is None
    barrier = asyncio.Event()
    running = {"left": False, "right": False}
    current = "degraded"
    canceled = asyncio.Event()

    async def left():
        running["left"] = True
        if running["right"]:
            barrier.set()
        await barrier.wait()
        return {"status": current, "latencyMs": 77}

    async def right():
        running["right"] = True
        if running["left"]:
            barrier.set()
        await barrier.wait()
        return {"status": "operational"}

    async def slow():
        try:
            await asyncio.Event().wait()
        finally:
            canceled.set()

    async def failing():
        raise ValueError("Internal DSN must remain private")

    provider.register(create_custom_check("left", left))
    provider.register(create_custom_check("right", right))
    provider.register(create_custom_check("error", failing))
    provider.register(create_custom_check("slow", slow))
    assert provider.get_registered_checks() == ["left", "right", "error", "slow"]
    async with app.router.lifespan_context(app):
        first = await monitoring.run_all()
        assert first["status"] == "down" and canceled.is_set()
        assert first["timestamp"].endswith("Z")
        assert first["checks"]["left"]["latencyMs"] == 77
        assert first["checks"]["right"]["status"] == "operational"
        assert first["checks"]["right"]["latencyMs"] >= 0
        assert first["checks"]["left"]["checkedAt"].endswith("Z")
        assert first["checks"]["error"]["message"] == "Check failed (ValueError)."
        assert first["checks"]["slow"]["message"] == "Check timed out after 100ms."
        assert monitoring.get_latest() == first
        first["checks"].clear()
        assert monitoring.get_latest()["checks"]
        assert provider.deregister("slow") and not provider.deregister("slow")
        provider.register(create_custom_check("error", right, "replacement"))
        second = await monitoring.run_all()
        assert (
            second["status"] == "degraded"
            and second["checks"]["error"]["category"] == "replacement"
        )
        current = "operational"
        assert (await monitoring.run_all())["status"] == "operational"
    records = [json.loads(line) for line in stream.getvalue().splitlines()]
    left_levels = [entry["level"] for entry in records if "'left'" in entry["msg"]]
    assert left_levels == [40, 20, 30]
    assert "Internal DSN" not in stream.getvalue()


async def test_optional_monitor_and_real_database_probe(resource_database):
    bonds = BondRegistry()
    monitor = Monitoring(bonds)
    assert not monitor.has_provider() and monitor.get_optional_provider() is None
    with pytest.raises(LookupError, match="Monitoring provider not configured"):
        monitor.get_latest()
    locale = I18n(bonds)
    locale.add_translations(
        "en", {"monitoring.error.noProvider": "Missing application monitor"}
    )
    with pytest.raises(LookupError, match="Missing application monitor"):
        await monitor.run_all()
    monitor.set_provider(DefaultMonitoring())
    assert (await monitor.run_all())["status"] == "operational"
    database = create_database_check(bonds)
    present = create_bond_check(bonds, "database")
    assert (await database.check())["status"] == "down"
    assert (await present.check())["status"] == "down"
    bonds.bond("database", resource_database)
    await resource_database.open()
    try:
        assert (await database.check())["status"] == "operational"
        assert (await present.check())["status"] == "operational"
    finally:
        await resource_database.close()


@pytest.mark.parametrize("kind", ["memory", "redis", "memcached"])
async def test_cache_probe_round_trips_without_collisions(kind):
    if kind == "redis":
        from molecule_api.bonds.redis_cache import RedisCache

        if not (url := os.getenv("MOLECULE_TEST_REDIS_URL")):
            pytest.skip(
                "MOLECULE_TEST_REDIS_URL is required for Redis probe verification"
            )
        cache = RedisCache.from_url(url, prefix=f"monitor:{uuid4().hex}:")
    elif kind == "memcached":
        from molecule_api.bonds.memcached_cache import MemcachedCache

        if not (servers := os.getenv("MOLECULE_TEST_MEMCACHED_SERVERS")):
            pytest.skip(
                "MOLECULE_TEST_MEMCACHED_SERVERS is required for Memcached probe verification"
            )
        cache = MemcachedCache(servers, prefix=f"monitor:{uuid4().hex}:")
    else:
        cache = MemoryCache()
    bonds = BondRegistry()
    check = create_cache_check(bonds)
    assert (await check.check())["message"] == "Cache bond not configured."
    bonds.bond("cache", cache)
    try:
        await cache.set("__molecule_health_check__", "existing record")
        outcomes = await asyncio.gather(*(check.check() for _ in range(10)))
        assert all(result["status"] == "operational" for result in outcomes)
        assert await cache.get("__molecule_health_check__") == "existing record"
        await cache.delete("__molecule_health_check__")
    finally:
        await cache.close()


async def test_http_probe_custom_status_latency_timeout_and_privacy(
    monkeypatch, caplog
):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    caplog.set_level("DEBUG", logger="httpcore")
    secret = uuid4().hex

    async def accept(reader, writer):
        try:
            request = await reader.readuntil(b"\r\n\r\n")
            if request.startswith(b"GET /timeout"):
                await reader.read()
                return
            if request.startswith(b"GET /degraded"):
                await asyncio.sleep(0.03)
            writer.write(
                f"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nX-Private-Diagnostic: {secret}\r\nConnection: close\r\n\r\n".encode()
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with server:
        base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        healthy = create_http_check(f"{base}/health?token={secret}")
        assert healthy.name == "127.0.0.1" and healthy.category == "external"
        assert (await healthy.check())["status"] == "operational"
        wrong = await create_http_check(base + "/health", expected_status=200).check()
        degraded = await create_http_check(
            base + "/degraded", expected_status=202, degraded_threshold_ms=5
        ).check()
        timeout = await create_http_check(base + "/timeout", timeout_ms=20).check()
    assert wrong["status"] == "down" and wrong["message"] == "HTTP 202 response."
    assert degraded["status"] == "degraded" and degraded["latencyMs"] >= 5
    assert timeout["status"] == "down" and timeout["message"] == "Request timed out."
    leaked = secret in caplog.text
    assert not leaked


async def test_http_probe_resolves_localized_status_and_same_origin_redirects():
    crossed = []

    async def foreign(reader, writer):
        crossed.append(True)
        writer.close()
        await writer.wait_closed()

    separate = await asyncio.start_server(foreign, "127.0.0.1", 0)
    foreign_port = separate.sockets[0].getsockname()[1]

    async def configured(reader, writer):
        try:
            request = await reader.readuntil(b"\r\n\r\n")
            if request.startswith(b"GET /same-origin"):
                reply = "302 Found\r\nLocation: /health"
            elif request.startswith(b"GET /other-origin"):
                reply = f"302 Found\r\nLocation: http://127.0.0.1:{foreign_port}/health"
            else:
                reply = "204 No Content"
            writer.write(
                f"HTTP/1.1 {reply}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode()
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(configured, "127.0.0.1", 0)
    bonds = BondRegistry()
    I18n(bonds).add_translations(
        "en", {"monitoring.check.http.badStatus": "Unexpected status {{status}}"}
    )
    async with server, separate:
        base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        assert (await create_http_check(base + "/same-origin").check())[
            "status"
        ] == "operational"
        assert (
            await create_http_check(base + "/same-origin", expected_status=302).check()
        )["status"] == "operational"
        rejected = await create_http_check(base + "/other-origin", bonds=bonds).check()
        assert rejected["status"] == "down"
        assert rejected["message"] == "Unexpected status 302"
    assert not crossed
