"""SQLite-shaped D1 bindings and Cloudflare's hosted query envelope."""

import json
import sqlite3
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from molecule_api.bonds.d1 import D1Pool
from molecule_api.bonds.json_http import VendorError


class _Prepared:
    def __init__(self, database, statement, values=()):
        self._db, self._statement, self._values = database, statement, values

    def bind(self, *values):
        return _Prepared(self._db, self._statement, values)

    async def all(self):
        cursor = self._db.execute(self._statement, self._values)
        return {
            "results": [dict(row) for row in cursor.fetchall()],
            "meta": {"changes": max(0, cursor.rowcount)},
        }


class _Binding:
    def __init__(self, database):
        self._db = database

    def prepare(self, sql):
        return _Prepared(self._db, sql)


async def test_d1_binding_reuses_sqlite_parameters_and_affected_counts():
    engine = sqlite3.connect(":memory:")
    engine.row_factory = sqlite3.Row
    pool = D1Pool(_Binding(engine), schema_prepared=True)
    try:
        await pool.open()
        await pool.migrate(["This schema was applied outside the bond."])
        await pool.query(
            "CREATE TABLE checks (id INTEGER PRIMARY KEY, enabled INTEGER, payload TEXT, started TEXT)"
        )
        when = datetime(2027, 1, 1, tzinfo=UTC)
        inserted = await pool.query(
            "INSERT INTO checks VALUES ($2, $1, $3, $4) RETURNING id, enabled, payload, started",
            (True, 4, {"fixture": [1]}, when),
        )
        assert inserted.rows == [
            {
                "id": 4,
                "enabled": 1,
                "payload": '{"fixture":[1]}',
                "started": "2027-01-01T00:00:00.000Z",
            }
        ]
        assert inserted.row_count == 1 and [
            field.name for field in inserted.fields
        ] == ["id", "enabled", "payload", "started"]
        async with pool.connect() as connection:
            selected = await connection.query(
                "SELECT '$3' AS literal, $1 AS a, $1 AS b", (True,)
            )
            assert selected.rows == [{"literal": "$3", "a": 1, "b": 1}]
        with pytest.raises(NotImplementedError, match="no interactive transactions"):
            async with pool.transaction():
                pytest.fail("a D1 interactive transaction was silently accepted")
        assert (
            await pool.query("DELETE FROM checks WHERE id = ?", (4,))
        ).row_count == 1
        assert (await pool.query("SELECT id FROM checks")).rows == []
    finally:
        await pool.close()
        engine.close()


@pytest.fixture
def d1_api():
    messages = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages.append((self.path, request))
            if self.headers.get("Authorization") != "Bearer fixture-d1":
                code, data = (
                    403,
                    {
                        "success": False,
                        "errors": [{"message": "fixture-redacted-vendor-detail"}],
                    },
                )
            elif request["sql"] == "SELECT ? AS fruit":
                code, data = (
                    200,
                    {
                        "success": True,
                        "result": [
                            {
                                "success": True,
                                "meta": {"changes": 0},
                                "results": [{"fruit": request["params"][0]}],
                            }
                        ],
                    },
                )
            else:
                code, data = (
                    200,
                    {
                        "success": True,
                        "result": [
                            {
                                "success": False,
                                "error": "fixture-redacted-vendor-detail",
                            }
                        ],
                    },
                )
            body = json.dumps(data).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", messages
        finally:
            server.shutdown()
            worker.join()


async def test_d1_hosted_auth_endpoint_envelope_and_migration_gate(d1_api, monkeypatch):
    url, messages = d1_api
    for key in (
        "D1_ACCOUNT_ID",
        "D1_DATABASE_ID",
        "D1_API_TOKEN",
        "D1_SCHEMA_PREPARED",
    ):
        monkeypatch.delenv(key, raising=False)
    pool = D1Pool(base_url=url)
    try:
        with pytest.raises(VendorError, match="D1_ACCOUNT_ID"):
            await pool.open()
        with pytest.raises(NotImplementedError, match="Wrangler"):
            await pool.migrate(["SELECT 1"])
        assert messages == []
        monkeypatch.setenv("D1_ACCOUNT_ID", "account / 1")
        monkeypatch.setenv("D1_DATABASE_ID", "fixture-db")
        monkeypatch.setenv("D1_API_TOKEN", "fixture-d1")
        monkeypatch.setenv("D1_SCHEMA_PREPARED", "1")
        await pool.open()
        await pool.migrate(["SELECT 1"])
        assert (await pool.query("SELECT $1 AS fruit", ("apple",))).rows == [
            {"fruit": "apple"}
        ]
        assert messages[0] == (
            "/accounts/account%20%2F%201/d1/database/fixture-db/query",
            {"sql": "SELECT ? AS fruit", "params": ["apple"]},
        )
        with pytest.raises(VendorError, match="could not execute") as failure:
            await pool.query("SELECT 2")
        assert "fixture-redacted-vendor-detail" not in str(failure.value)
        monkeypatch.setenv("D1_API_TOKEN", "invalid-fixture")
        with pytest.raises(VendorError, match="HTTP 403") as failure:
            await pool.query("SELECT 2")
        assert "fixture-redacted-vendor-detail" not in str(failure.value)
    finally:
        await pool.close()
