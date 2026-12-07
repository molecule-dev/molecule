"""Verify request metrics through the selected analytics bond."""

import logging
from uuid import uuid4

from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient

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
