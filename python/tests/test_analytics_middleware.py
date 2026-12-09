"""Verify request metrics through the selected analytics bond."""

import asyncio
import logging
from uuid import uuid4

import httpx
from fastapi.responses import Response, StreamingResponse
from fastapi.testclient import TestClient
from starlette.background import BackgroundTask

from molecule_api.analytics import Analytics
from molecule_api.analytics_middleware import AnalyticsMiddlewareOptions
from molecule_api.bond import BondRegistry
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.server import create_app


class RecordingAnalytics:
    def __init__(self):
        self.events = []
        self.failure = None

    async def identify(self, user):
        pass

    async def track(self, event):
        if self.failure:
            raise RuntimeError(self.failure)
        self.events.append(event)

    async def page(self, page):
        pass


def test_request_analytics_records_completed_responses_with_safe_paths():
    private = uuid4().hex
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond(
        "analytics-middleware",
        AnalyticsMiddlewareOptions(exclude_paths=("/health", "/skip/{key}")),
    )
    analytics = RecordingAnalytics()
    app = create_app(bonds)

    @app.get("/chunks/{key}")
    async def chunks(key: str):
        async def data():
            yield b"one"
            assert not analytics.events
            yield b"two"

        return StreamingResponse(data(), status_code=202)

    @app.get("/skip/{key}")
    async def skip(key: str):
        return {}

    @app.get("/failure")
    async def failure():
        raise RuntimeError(private)

    with TestClient(app) as client:
        assert client.get("/health/live").status_code == 200
        Analytics(bonds).set_provider(analytics)
        assert client.get("/health").status_code == 200
        assert client.get(f"/skip/{private}").status_code == 200
        response = client.get(f"/chunks/{private}", params={"token": private})
        assert (response.status_code, response.content) == (202, b"onetwo")
        assert client.get(f"/missing/{private}").status_code == 404
        assert client.get("/failure").status_code == 500

    assert [event["name"] for event in analytics.events] == ["api.request"] * 3
    properties = [event["properties"] for event in analytics.events]
    assert [(item["path"], item["status"]) for item in properties] == [
        ("/chunks/{key}", 202),
        ("<unmatched>", 404),
        ("/failure", 500),
    ]
    for item in properties:
        assert item.keys() == {"method", "path", "status", "duration_ms"}
        assert item["method"] == "GET"
        assert isinstance(item["duration_ms"], int) and item["duration_ms"] >= 0
    if private in repr(analytics.events):
        raise AssertionError("A private request value appeared in analytics")


def test_analytics_provider_failure_does_not_change_response_or_expose_error(caplog):
    private = uuid4().hex
    analytics = RecordingAnalytics()
    analytics.failure = private
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("analytics-middleware", AnalyticsMiddlewareOptions())
    Analytics(bonds).set_provider(analytics)

    with (
        caplog.at_level(logging.DEBUG, logger="molecule_api.analytics_middleware"),
        TestClient(create_app(bonds)) as client,
    ):
        assert client.get("/health/live").json() == {"status": "ok"}
    assert "api.request analytics track failed (RuntimeError)" in caplog.text
    if private in caplog.text:
        raise AssertionError("A private analytics provider error appeared in logging")


async def test_analytics_delivery_does_not_hold_the_completed_request():
    started, release, delivered = asyncio.Event(), asyncio.Event(), asyncio.Event()

    class SlowAnalytics(RecordingAnalytics):
        async def track(self, event):
            started.set()
            await release.wait()
            await super().track(event)
            delivered.set()

    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("analytics-middleware", AnalyticsMiddlewareOptions())
    provider = SlowAnalytics()
    Analytics(bonds).set_provider(provider)
    app = create_app(bonds)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        try:
            response = await asyncio.wait_for(client.get("/health/live"), 2)
            await asyncio.wait_for(started.wait(), 2)
            assert response.status_code == 200 and not delivered.is_set()
        finally:
            release.set()
        await asyncio.wait_for(delivered.wait(), 2)
    assert [item["properties"]["status"] for item in provider.events] == [200]


async def test_analytics_dispatches_when_body_completes_before_background_work():
    started = asyncio.Event()

    class Observer(RecordingAnalytics):
        async def track(self, event):
            await super().track(event)
            started.set()

    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("analytics-middleware", AnalyticsMiddlewareOptions())
    provider = Observer()
    Analytics(bonds).set_provider(provider)
    app = create_app(bonds)

    async def background():
        await asyncio.wait_for(started.wait(), 2)

    @app.get("/complete")
    async def complete():
        return Response("completed", background=BackgroundTask(background))

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get("/complete")
    assert response.status_code == 200 and response.text == "completed"
    assert [
        (event["properties"]["path"], event["properties"]["status"])
        for event in provider.events
    ] == [("/complete", 200)]


async def test_shutdown_drains_request_events_before_closing_managed_analytics():
    operations = []

    class Provider(RecordingAnalytics):
        async def track(self, event):
            await asyncio.sleep(0.01)
            operations.append("track")
            await super().track(event)

        async def close(self):
            operations.append("close")

    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("analytics-middleware", AnalyticsMiddlewareOptions())
    provider = Provider()
    Analytics(bonds).set_provider(provider)
    app = create_app(bonds, close_providers=[provider])
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        assert (await client.get("/health/live")).status_code == 200
        assert operations == []
    assert operations == ["track", "close"]
    assert [event["name"] for event in provider.events] == ["api.request"]
