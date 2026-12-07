"""Verify lifecycle registration, probes, request tracking, and teardown."""

import asyncio

import httpx
import pytest
from starlette.responses import StreamingResponse

from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_lifecycle import ASGILifecycle
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.process_lifecycle import (
    CheckOutcome,
    DrainHook,
    LifecycleCheck,
    ProcessLifecycle,
    ShutdownHook,
    WarmupStep,
)
from molecule_api.server import create_app


@pytest.mark.asyncio
async def test_deferred_and_swapped_registrations_stay_with_their_application():
    bonds = BondRegistry()
    accessor = ProcessLifecycle(bonds)
    assert not accessor.has_provider()
    remove = accessor.register_liveness_check(
        LifecycleCheck("optional", lambda: False, critical=False)
    )
    remove_before_bond = accessor.register_liveness_check(
        LifecycleCheck("removed", lambda: False)
    )
    remove_before_bond()
    first = ASGILifecycle()
    ProcessLifecycle(bonds).set_provider(first)
    assert accessor.has_provider()
    result = await accessor.is_live()
    assert result["live"] and [check["name"] for check in result["checks"]] == [
        "optional"
    ]
    second = ASGILifecycle()
    accessor.set_provider(second)
    old_report = await first.is_live()
    assert old_report["live"] and old_report["state"] == "starting"
    assert old_report["checks"] == []
    assert [check["name"] for check in (await second.is_live())["checks"]] == [
        "optional"
    ]
    remove()
    assert (await second.is_live())["checks"] == []


@pytest.mark.asyncio
async def test_warmup_timeouts_readiness_and_ordered_teardown():
    provider = ASGILifecycle()
    assert provider.state() == "starting"
    assert not (await provider.is_ready())["ready"]
    warmup_calls = []

    async def warmed():
        warmup_calls.append("started")
        await asyncio.sleep(10)

    provider.register_warmup_step(WarmupStep("timeout", warmed, timeout_ms=10))
    provider.mark_ready()
    assert provider.state() == "ready"
    assert not (await provider.is_ready())["warm"]
    original, same = await asyncio.gather(provider.run_warmup(), provider.run_warmup())
    assert original == same and warmup_calls == ["started"]
    assert not original["ok"] and original["steps"][0]["timedOut"]

    mandatory = True

    async def notice():
        await asyncio.sleep(10)

    provider.register_readiness_check(
        LifecycleCheck("critical", lambda: CheckOutcome(mandatory, "safe detail"))
    )
    provider.register_readiness_check(
        LifecycleCheck("slow", notice, timeout_ms=10, critical=False)
    )
    first_passing = await provider.is_ready()
    assert first_passing["warm"] and not first_passing["ready"]
    assert first_passing["checks"][0]["detail"] == "safe detail"
    assert first_passing["checks"][1]["timedOut"]
    assert (await provider.is_ready())["ready"]
    mandatory = False
    assert not (await provider.is_ready())["ready"]
    mandatory = True
    assert not (await provider.is_ready())["ready"]

    order = []
    provider.register_drain_hook(
        DrainHook("last", lambda reason: order.append(("last", reason)))
    )
    provider.register_drain_hook(
        DrainHook("first", lambda reason: order.append(("first", reason)), order=-5)
    )
    provider.register_shutdown_hook(
        ShutdownHook("tail", lambda: order.append("tail"), order=10)
    )

    def broken():
        raise RuntimeError("private diagnostic text")

    provider.register_shutdown_hook(ShutdownHook("failure", broken))
    provider.register_shutdown_hook(ShutdownHook("timeout", notice, timeout_ms=10))
    provider.start_draining("test")
    assert (await provider.is_ready())["checks"] == []
    assert (await provider.is_live())["live"]
    release = provider.begin_request()
    assert not await provider.wait_for_requests_to_drain(5)
    drained = asyncio.create_task(provider.wait_for_requests_to_drain(500))
    release()
    release()
    assert await drained and provider.in_flight_requests() == 0
    assert all(report["ok"] for report in await provider.run_drain_hooks("test"))
    assert all(report["ok"] for report in await provider.run_drain_hooks("second"))
    stopped, repeated = await asyncio.gather(
        provider.run_shutdown_hooks(), provider.run_shutdown_hooks()
    )
    assert (
        stopped == repeated
        and stopped["state"] == "stopped"
        and stopped["reason"] == "test"
    )
    assert [hook["name"] for hook in stopped["hooks"]] == ["failure", "timeout", "tail"]
    assert [hook.get("error") for hook in stopped["hooks"]] == [
        "RuntimeError",
        "timed out after 10ms",
        None,
    ]
    assert order == [("first", "test"), ("last", "test"), "tail"]
    assert not (await provider.is_live())["live"]


@pytest.mark.asyncio
async def test_asgi_health_and_drain_track_an_in_flight_stream():
    database = SQLitePool(":memory:")
    bonds = BondRegistry()
    bonds.bond("database", database)
    lifecycle = ProcessLifecycle(bonds)

    class FailedProbe:
        async def ping(self):
            raise RuntimeError("private connection detail")

    bonds.bond("cache", FailedProbe())
    bonds.bond("queue", FailedProbe())
    lifecycle.set_provider(ASGILifecycle())
    app = create_app(bonds)
    start = asyncio.Event()
    finish = asyncio.Event()

    @app.get("/stream")
    async def stream():
        async def events():
            start.set()
            yield b"one"
            await finish.wait()
            yield b"two"

        return StreamingResponse(events())

    phases = []
    lifecycle.register_drain_hook(
        DrainHook("drain", lambda _: phases.append("draining"))
    )

    async def shutdown():
        assert await database.query("SELECT 1")
        phases.append("shutdown")

    lifecycle.register_shutdown_hook(ShutdownHook("stop", shutdown))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        await lifecycle.run_warmup()
        assert (await client.get("/health/ready")).status_code == 503
        ready = await client.get("/health/ready")
        assert ready.status_code == 200 and ready.headers["Cache-Control"] == "no-store"
        assert ready.json()["inFlightRequests"] == 0
        database_health, cache_health, queue_health = ready.json()["checks"]
        assert database_health["name"] == "database" and database_health["ok"]
        assert cache_health["name"] == "cache" and not cache_health["critical"]
        assert cache_health["detail"] == "RuntimeError"
        assert queue_health["name"] == "queue" and not queue_health["critical"]
        assert queue_health["detail"] == "RuntimeError"
        stream_task = asyncio.create_task(client.get("/stream"))
        try:
            await asyncio.wait_for(start.wait(), timeout=1)
            lifecycle.start_draining("test")
            draining = await client.get("/health/ready")
            assert (
                draining.status_code == 503
                and draining.headers["Connection"] == "close"
            )
            assert (
                draining.json()["status"] == "draining"
                and draining.json()["inFlightRequests"] == 1
            )
            assert (await client.get("/health/live")).json()["status"] == "live"
        finally:
            finish.set()
            assert (await stream_task).content == b"onetwo"
        assert await lifecycle.wait_for_requests_to_drain(1000)
    assert phases == ["draining", "shutdown"]
