"""Verify request logging through FastAPI and the ASGI response lifecycle."""

import logging
from uuid import uuid4

from fastapi.responses import StreamingResponse
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.request_logging import RequestLogOptions
from molecule_api.server import create_app


def test_request_logs_status_fields_and_route_template(caplog):
    private = uuid4().hex

    def fields(scope, _status):
        if scope.get("path") == "/fail":
            raise RuntimeError(private)
        return {"source": "test"}

    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond(
        "request-logging",
        RequestLogOptions(base_fields={"service": "api"}, resolve_fields=fields),
    )
    app = create_app(bonds)

    @app.get("/chunks/{key}")
    def chunks(key: str):
        return StreamingResponse(iter((b"one", b"two")))

    @app.get("/fail", status_code=500)
    def fail():
        return {"status": "failed"}

    with (
        caplog.at_level(logging.INFO, logger="molecule_api.request_logging"),
        TestClient(app) as client,
    ):
        assert client.get("/health").status_code == 200
        assert client.get("/health/live").status_code == 200
        response = client.get(
            f"/chunks/{private}",
            params={"token": private},
            headers={"Authorization": f"Bearer {private}"},
        )
        assert response.content == b"onetwo"
        assert client.get("/missing").status_code == 404
        assert client.get("/fail").status_code == 500
    records = [item for item in caplog.records if item.getMessage() == "http.request"]
    fields = [record.request_fields for record in records]
    assert [record.levelno for record in records] == [
        logging.INFO,
        logging.INFO,
        logging.WARNING,
        logging.ERROR,
    ]
    assert [entry["path"] for entry in fields] == [
        "/health/live",
        "/chunks/{key}",
        "<unmatched>",
        "/fail",
    ]
    assert all(
        entry["method"] == "GET" and entry["duration_ms"] >= 0 for entry in fields
    )
    assert all(entry["service"] == "api" for entry in fields)
    assert fields[1]["source"] == "test"
    assert "source" not in fields[-1]
    if private in repr(fields) or private in caplog.text:
        raise AssertionError("A private request value appeared in logging")


def test_completed_records_use_the_current_application_logger():
    calls = []

    class Sink:
        def info(self, message, data):
            calls.append(("info", message, data))

        def warn(self, message, data):
            calls.append(("warn", message, data))

    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("request-logging", RequestLogOptions())
    app = create_app(bonds)
    with TestClient(app) as client:
        bonds.bond("logger", Sink())
        assert client.get("/health/live").status_code == 200
        assert client.get("/absent").status_code == 404
    assert [(level, message, data["status"]) for level, message, data in calls] == [
        ("info", "http.request", 200),
        ("warn", "http.request", 404),
    ]
