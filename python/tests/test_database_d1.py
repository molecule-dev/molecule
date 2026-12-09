"""SQLite-shaped D1 bindings and Cloudflare's hosted query envelope."""

import asyncio
import json
import os
import shutil
import sqlite3
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from pathlib import Path
from threading import Thread
from uuid import UUID, uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.d1 import D1Pool, create_provider
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.sqlite import SQL_CAPABILITIES as SQLITE_CAPABILITIES
from molecule_api.bonds.sqlite import translate_ddl
from molecule_api.default_bonds import DefaultBonds
from molecule_api.http import ApiError
from molecule_api.resources.wiki_pages import PageCreate, PagePatch, WikiPages
from molecule_api.search import Search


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

    async def batch(self, statements):
        self._db.execute("BEGIN")
        try:
            results = [await statement.all() for statement in statements]
        except BaseException:
            self._db.rollback()
            raise
        else:
            self._db.commit()
            return results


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


async def test_d1_batch_is_atomic_and_reports_only_driver_classification():
    engine = sqlite3.connect(":memory:", isolation_level=None)
    engine.row_factory = sqlite3.Row
    failures = []
    pool = D1Pool(_Binding(engine), on_failure=failures.append)
    try:
        await pool.query("CREATE TABLE checks (id INTEGER PRIMARY KEY, label TEXT NOT NULL)")
        returned = await pool.batch([
            ("INSERT INTO checks VALUES ($2, $1) RETURNING id", ("first", 1)),
            ("SELECT label FROM checks WHERE id = ?", (1,)),
        ])
        assert [result.rows for result in returned] == [[{"id": 1}], [{"label": "first"}]]
        assert [result.row_count for result in returned] == [1, 1]
        with pytest.raises(sqlite3.IntegrityError) as failed:
            await pool.batch([
                ("UPDATE checks SET label = $1 WHERE id = $2", ("sensitive fixture", 1)),
                ("INSERT INTO checks VALUES ($1, $2)", (1, "duplicate fixture")),
            ])
        assert failed.value.sqlite_errorname == "SQLITE_CONSTRAINT_PRIMARYKEY"
        assert (await pool.query("SELECT label FROM checks")).rows == [{"label": "first"}]
        assert failures == [{
            "provider": "d1", "operation": "batch", "error": "IntegrityError",
            "code": "SQLITE_CONSTRAINT_PRIMARYKEY",
        }]
        assert await pool.batch([]) == []
    finally:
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
        assert [item.key for item in pool.secret_definitions] == [
            "D1_ACCOUNT_ID", "D1_DATABASE_ID", "D1_API_TOKEN",
        ]
        with pytest.raises(NotImplementedError, match="Workers D1 binding"):
            await pool.batch([("SELECT 1", ())])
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


async def test_live_workers_d1_binding_rolls_back_the_entire_batch(tmp_path):
    node = shutil.which("node")
    wrangler = os.getenv("MOLECULE_TEST_ARCHIVE_D1_WRANGLER")
    if node is None or not wrangler:
        pytest.skip("The local Wrangler D1 runtime is required")
    launcher = Path(wrangler).resolve()
    # Resolve from Wrangler itself so the fixture uses the installed Miniflare version.
    oracle = launcher.parents[1] / "package.json"
    assert oracle.is_file()
    node_dependencies = os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR")
    loader = Path(__file__).with_name("node_api_provider.ts").resolve().as_uri()
    script = """
      import { createRequire } from 'node:module';
      import { createInterface } from 'node:readline';
      const [oracle, loader, ...fixtures] = process.argv.slice(2);
      const require = createRequire(oracle);
      const {Miniflare, convertV4MiniflareOptions} = require('miniflare');
      const options = {modules: true, script: 'export default { fetch: () => new Response() };',
        compatibilityDate: '2025-01-01', d1Databases: {DB: 'molecule-parity-d1'}};
      const runtime = new Miniflare(convertV4MiniflareOptions?.(options) ?? options);
      try {
        const database = await runtime.getD1Database('DB');
        const original = fixtures.length ? await (await import(loader)).loadApiProvider('bonds/database/d1', fixtures) : undefined;
        const originalPool = original?.createPool({database});
        const originalStore = original?.createProvider({database});
        for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
          const {method, statements} = JSON.parse(line);
          try {
            let result;
            if (method === 'original-query') {
              const [{sql,args}] = statements;
              result = await originalPool.query(sql,args);
            } else if (method === 'original-store-find') {
              const [{table,id}] = statements;
              result = await originalStore.findById(table,id);
            } else {
              const prepared = statements.map(({sql, args}) => database.prepare(sql).bind(...args));
              result = method === 'batch' ? await database.batch(prepared) : await prepared[0].all();
            }
            process.stdout.write(JSON.stringify({result}) + '\\n');
          } catch {
            process.stdout.write(JSON.stringify({failed: true}) + '\\n');
          }
        }
      } finally {
        await runtime.dispose();
      }
    """
    fixture = tmp_path / "workers-d1.mjs"
    fixture.write_text(script, encoding="utf-8")
    dependencies = [str(Path(node_dependencies) / "package.json")] if node_dependencies else []
    child = await asyncio.create_subprocess_exec(
        node, str(fixture), str(oracle), loader, *dependencies,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env={"PATH": os.environ.get("PATH", os.defpath), "WRANGLER_SEND_METRICS": "false"},
    )
    assert child.stdin is not None and child.stdout is not None

    async def request(method, statements):
        child.stdin.write(json.dumps({"method": method, "statements": statements}).encode() + b"\n")
        await child.stdin.drain()
        line = await asyncio.wait_for(child.stdout.readline(), 18)
        assert line, "The local Workers runtime did not return a D1 response"
        result = json.loads(line)
        if result.get("failed"):
            raise RuntimeError("Worker D1 statement failed")
        return result["result"]

    class Statement:
        def __init__(self, sql, args=()):
            self.payload = {"sql": sql, "args": args}

        def bind(self, *values):
            return Statement(self.payload["sql"], values)

        async def all(self):
            return await request("one", [self.payload])

    class WorkersBinding:
        def prepare(self, sql):
            return Statement(sql)

        async def batch(self, statements):
            return await request("batch", [statement.payload for statement in statements])

    try:
        binding = WorkersBinding()
        configured = DefaultBonds().setup("database-d1", binding=binding)
        pool = configured.database
        assert isinstance(pool, D1Pool)
        assert {key: value["support"] for key, value in pool.sql_capabilities.items()} == {
            key: value["support"] for key, value in SQLITE_CAPABILITIES.items()
        }
        await pool.query("CREATE TABLE checks (id INTEGER PRIMARY KEY, label TEXT NOT NULL)")
        created, updated = await pool.batch([
            ("INSERT INTO checks VALUES ($2, $1) RETURNING id", ("before", 1)),
            ("SELECT id, label FROM checks", ()),
        ])
        assert created.rows == [{"id": 1}]
        assert updated.rows == [{"id": 1, "label": "before"}]
        with pytest.raises(RuntimeError, match="Worker D1 statement failed"):
            await pool.batch([
                ("UPDATE checks SET label = $1 WHERE id = $2", ("undone", 1)),
                ("INSERT INTO checks VALUES ($1, $2)", (1, "duplicate")),
            ])
        assert (await pool.query("SELECT label FROM checks")).rows == [{"label": "before"}]
        if node_dependencies:
            # The original bond sees Python's committed batch and its rolled-back update.
            assert await request("original-store-find", [{"table": "checks", "id": 1}]) == {
                "id": 1, "label": "before",
            }
            sql = "UPDATE checks SET label = $2 WHERE id = $1 RETURNING id, label"
            original = await request("original-query", [{"sql": sql, "args": [1, "both"]}])
            assert original == {"rows": [{"id": 1, "label": "both"}], "rowCount": 1}
            result = await pool.query("SELECT id, label FROM checks")
            assert result.rows == original["rows"] and result.row_count == original["rowCount"]
            await pool.query("CREATE TABLE documents (id TEXT NOT NULL PRIMARY KEY, title TEXT)")
            created = await create_provider(binding).create("documents", {"title": "From Python"})
            assert UUID(created["id"]).version == 4
            assert await request("original-store-find", [{"table": "documents", "id": created["id"]}]) == created
        await pool.query(
            "CREATE TABLE children (id INTEGER PRIMARY KEY, parent INTEGER "
            "REFERENCES checks(id) ON DELETE CASCADE, label TEXT NOT NULL)"
        )
        await pool.query("CREATE UNIQUE INDEX current_label ON children(label) WHERE id < 10")
        store = create_provider(binding)
        assert (await store.create("children", {"id": 2, "parent": 1, "label": "child"}))["id"] == 2
        with pytest.raises(RuntimeError, match="Worker D1 statement failed"):
            await store.create("children", {"id": 3, "parent": 1, "label": "child"})
        await store.create("children", {"id": 11, "parent": 1, "label": "child"})
        assert await store.count("children", parent=1) == 2
        # D1 reports the parent and both cascaded mutations in meta.changes.
        assert await store.delete("checks", id=1) == 3
        assert await store.count("children", parent=1) == 0

        wiki_schema = files("molecule_api").joinpath("schemas", "wiki_pages.sql")
        ddl = translate_ddl(wiki_schema.read_text(encoding="utf-8"))
        # The Workers connection lacks the host SQLite adapter's UUID function.
        for command in ddl.replace("DEFAULT (molecule_uuid())", "").split(";"):
            if command.strip():
                await pool.query(command)
        owner, space_id = str(uuid4()), str(uuid4())
        await store.create(
            "wiki_spaces", {"id": space_id, "owner_id": owner, "name": "D1 Wiki", "slug": "d1"}
        )
        wiki = WikiPages(store, Search(BondRegistry()))
        root = await wiki.create(PageCreate(space_id=space_id, title="Root"), owner)
        child_page = await wiki.create(
            PageCreate(space_id=space_id, title="Child", parent_id=root["id"]), owner
        )
        assert [page["id"] for page in await wiki.breadcrumbs(child_page)] == [
            root["id"], child_page["id"],
        ]
        with pytest.raises(ApiError, match="Invalid wiki page parent"):
            await wiki.update(root, PagePatch(parent_id=child_page["id"]), owner)
        with pytest.raises(ApiError, match="Page not found"):
            await wiki.delete(root, str(uuid4()))
        await wiki.delete(root, owner)
        assert await wiki.count(space_id) == 0
    finally:
        child.stdin.close()
        try:
            await asyncio.wait_for(child.wait(), 12)
        except TimeoutError:
            child.kill()
            await child.wait()
