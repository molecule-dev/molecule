"""Verify consistent audit contracts for private files and SQL storage."""

import asyncio
import csv
import json
import os
import shutil
from base64 import b64decode
from datetime import UTC, datetime, timedelta, timezone
from importlib.resources import files
from io import StringIO
from pathlib import Path
from uuid import uuid4

import pytest

from molecule_api.audit import Audit
from molecule_api.bond import BondRegistry
from molecule_api.bonds.database_audit import DatabaseAudit
from molecule_api.bonds.file_audit import FileAudit
from molecule_api.bonds.postgresql import PostgreSQLPool
from molecule_api.server import create_app


async def _exercise(audit: Audit):
    record = {
        "actor": 'Owner, "quoted"',
        "action": "create",
        "resource": "project",
        "resourceId": "p1",
        "details": {"region": "eu", "year": 2026},
        "userAgent": "header\nwith newline",
        "ip": "192.0.2.1",
    }
    await audit.log(record)
    stamp = (await audit.query({"actor": record["actor"]}))["data"][0]["timestamp"]
    await audit.log(
        {
            "actor": "Other",
            "action": "update",
            "resource": "project",
            "resourceId": "p2",
        }
    )
    assert audit.has_provider()
    full = await audit.query({"resource": "project"})
    assert full["total"] == 2 and full["totalPages"] == 1
    boundary = stamp.astimezone(timezone(timedelta(hours=2)))
    selected = await audit.query(
        {
            "actor": record["actor"],
            "resourceId": "p1",
            "startDate": boundary,
            "endDate": boundary,
        }
    )
    assert selected["total"] == 1
    assert all(selected["data"][0][key] == value for key, value in record.items())
    assert selected["data"][0]["timestamp"].tzinfo == UTC
    beyond = await audit.query({"resource": "project", "page": 3, "perPage": 1})
    assert beyond == {"data": [], "total": 2, "page": 3, "perPage": 1, "totalPages": 2}
    filtered = await audit.query(
        {"action": "create", "startDate": datetime.now(UTC) + timedelta(days=1)}
    )
    assert not filtered["data"]
    with pytest.raises(ValueError, match="positive"):
        await audit.query({"page": 0})

    raw = json.loads(
        await audit.audit_export({"resource": "project", "perPage": 1}, "json")
    )
    assert len(raw) == 2
    assert len({item["id"] for item in raw}) == 2
    assert all(item["timestamp"].endswith("Z") for item in raw)
    result = await audit.audit_export({"resourceId": "p1"}, "csv")
    csv_rows = list(csv.DictReader(StringIO(result.decode())))
    assert len(csv_rows) == 1
    assert csv_rows[0]["resourceId"] == record["resourceId"]
    assert csv_rows[0]["actor"] == record["actor"]
    assert csv_rows[0]["userAgent"] == record["userAgent"]
    assert json.loads(csv_rows[0]["details"]) == record["details"]


async def test_file_audit_rotation_and_safe_concurrent_append(tmp_path):
    audit = Audit(BondRegistry())
    assert not audit.has_provider()
    with pytest.raises(LookupError):
        audit.get_provider()
    audit.set_provider(FileAudit(tmp_path, max_file_size=300, file_prefix="events"))
    await _exercise(audit)
    await asyncio.gather(
        *(
            audit.log(
                {
                    "actor": "batch",
                    "action": "update",
                    "resource": "note",
                    "resourceId": f"n{i}",
                }
            )
            for i in range(16)
        )
    )
    assert (await audit.query({"actor": "batch"}))["total"] == 16
    paths = list(tmp_path.glob("events-*.ndjson"))
    assert len(paths) > 2
    assert all(path.stat().st_mode & 0o777 == 0o600 for path in paths)
    # One damaged line should preserve earlier and later records.
    damaged = paths[0]
    with damaged.open("ab") as stream:
        stream.write(b"{corrupt\n")
    assert (await audit.query({}))["total"] == 18
    with pytest.raises(ValueError, match="without path separators"):
        FileAudit(tmp_path, file_prefix="../escape")


async def test_file_audit_interoperates_with_the_original_typescript(tmp_path):
    node = shutil.which("node")
    module = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/audit/file/src/provider.ts"
    )
    if node is None or not module.is_file():
        pytest.skip("Node and the original TypeScript File Audit provider are required")
    audit = FileAudit(tmp_path, max_file_size=4096)
    await audit.log({
        "actor": "fixture", "action": "python-row", "resource": "note",
        "details": {"location": "Pärnu"}, "userAgent": 'Example, "client"\r\nline two',
    })
    path = next(tmp_path.glob("audit-*.ndjson"))
    with path.open("ab") as stream:
        stream.write(b"{damaged line\n")
    script = """
const { createProvider } = await import(process.argv[1]);
const provider = createProvider({ directory: process.argv[2], maxFileSize: 4096 });
const first = await provider.query({ actor: 'fixture' });
await Promise.all(Array.from({ length: 8 }, (_, index) => provider.log({
  actor: 'fixture', resource: 'note', action: `node-row-${index}`,
})));
process.stdout.write(JSON.stringify({ before: first.total, csv: (await provider.export({}, 'csv')).toString('base64') }));
"""
    proc = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, module.as_uri(), str(tmp_path),
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    result, _ = await asyncio.wait_for(proc.communicate(), 20)
    assert proc.returncode == 0, "The TypeScript File Audit fixture did not complete"
    original = json.loads(result)
    assert original["before"] == 1
    assert (await audit.query({"actor": "fixture"}))["total"] == 9
    assert await audit.export({}, "csv") == b64decode(original["csv"])


async def test_database_audit_migrates_generated_apps_and_reads_existing_tables(
    resource_database,
):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    audit = Audit(bonds)
    audit.set_provider(DatabaseAudit.for_application(resource_database))
    app = create_app(bonds)
    async with app.router.lifespan_context(app):
        await _exercise(audit)
        schema = (
            files("molecule_api")
            .joinpath("schemas", "audit_log.sql")
            .read_text(encoding="utf-8")
        )
        await resource_database.migrate(
            [
                schema.replace("audit_log", "existing_audit").replace(
                    "timestamptz", "text"
                )
            ]
        )
        audit.set_provider(DatabaseAudit(resource_database, "existing_audit"))
        await _exercise(audit)
        with pytest.raises(ValueError, match="Invalid database identifier"):
            DatabaseAudit(resource_database, "untrusted-name")


async def test_database_audit_uses_one_live_postgres_table_from_both_runtimes(tmp_path):
    root = os.getenv("MOLECULE_TEST_AUDIT_JS_DIR")
    database_url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    node = shutil.which("node")
    if not root or not database_url or not node:
        pytest.skip("The live PostgreSQL and TypeScript fixtures are required")
    native_sql = files("molecule_api").joinpath("schemas", "audit_log.sql").read_text(encoding="utf-8")
    module = Path(__file__).resolve().parents[2] / "packages/api/bonds/audit/database/src/provider.ts"
    shutil.copyfile(module, tmp_path / "provider.ts")
    (tmp_path / "node_modules").symlink_to(Path(root, "node_modules"))
    runner = tmp_path / "audit-test.mjs"
    runner.write_text("""
import { setStore } from '@molecule/api-database';
import { closeDefaultPool, store } from '@molecule/api-database-postgresql';
import { createProvider } from './provider.ts';
setStore(store);
const provider = createProvider({ tableName: process.argv[2] });
try {
  const first = await provider.query({ actor: 'same-actor' });
  const stamp = first.data[0].timestamp;
  const inRange = await provider.query({ startDate: stamp, endDate: stamp });
  await provider.log({ actor: 'same-actor', action: 'node', resource: 'note', details: { label: 'Õ' } });
  const page = await provider.query({ actor: 'same-actor', perPage: 1 });
  const csv = await provider.export({ actor: 'same-actor', perPage: 1 }, 'csv');
  process.stdout.write(JSON.stringify({ first: first.total, inRange: inRange.total,
    page: page.data[0].id, count: page.total, csv: csv.toString('base64') }) + '\\n');
} finally {
  await closeDefaultPool();
}
""", encoding="utf-8")
    pool = PostgreSQLPool(database_url)
    table = f"test_audit_{uuid4().hex}"
    audit = DatabaseAudit(pool, table)
    try:
        await pool.migrate([native_sql.replace("audit_log", table)])
        await audit.log({
            "actor": "same-actor", "action": "python", "resource": "note",
            "details": {"label": "õ"}, "userAgent": "fixture\r\nAgent",
        })
        proc = await asyncio.create_subprocess_exec(
            node, str(runner), table, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env={"PATH": os.environ.get("PATH", os.defpath), "DATABASE_URL": database_url},
        )
        output, _ = await asyncio.wait_for(proc.communicate(), 25)
        assert proc.returncode == 0, "The TypeScript database audit fixture did not complete"
        original = json.loads(output.splitlines()[-1])
        assert (original["first"], original["inRange"], original["count"]) == (1, 1, 2)
        page = await audit.query({"actor": "same-actor", "perPage": 1})
        assert page["total"] == 2 and page["data"][0]["id"] == original["page"]
        assert await audit.export({"actor": "same-actor", "perPage": 1}, "csv") == b64decode(original["csv"])
    finally:
        await pool.query(f'DROP TABLE IF EXISTS "{table}"')
        await pool.close()
