"""Local database snapshot and restore fixtures for project archives."""

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.archive_local_databases import (
    DuckDBExternalState,
    SQLiteExternalState,
)
from molecule_api.project_archive import ARCHIVE_FORMAT_VERSION, ProjectArchives


def materialize(root, capture):
    root.mkdir()
    for part in capture["parts"]:
        path = root / part["path"]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(part["content"])
    return {
        "projectId": "fixture-project",
        "records": capture["records"],
        "partPath": lambda path: root / path,
    }


async def test_sqlite_archive_captures_committed_wal_and_restores_atomically(tmp_path):
    database = tmp_path / "fixture project.sqlite"
    scope = ProjectArchives(BondRegistry())
    assert ARCHIVE_FORMAT_VERSION == 3 and not scope.has_provider()
    with pytest.raises(LookupError, match="ProjectArchive provider not configured"):
        scope.require_provider()
    assert not scope.has_external_state_providers()

    async def database_paths(project_id):
        return [str(database)] if project_id == "fixture-project" else []

    sqlite = SQLiteExternalState(database_paths)
    scope.set_external_state_provider(sqlite)
    scope.set_external_state_provider(DuckDBExternalState(lambda _project: []))
    assert scope.has_external_state_providers()
    assert scope.get_external_state_provider("sqlite") is sqlite
    assert list(scope.get_external_state_providers()) == ["sqlite", "duckdb"]
    assert scope.get_external_state_provider("unwired") is None
    assert await sqlite.capture({"projectId": "empty", "workDir": tmp_path}) == {
        "parts": [],
        "records": [],
    }

    with closing(sqlite3.connect(database)) as db:
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE UNIQUE, data BLOB);
            CREATE TABLE events (name TEXT);
            CREATE TRIGGER note AFTER INSERT ON item BEGIN INSERT INTO events VALUES (new.name); END;
        """)
        db.execute("INSERT INTO item VALUES (?, ?, ?)", (7, "Molecule 🌐", b"\x00\xff"))
        db.commit()
        assert Path(str(database) + "-wal").exists()
        capture = await sqlite.capture(
            {"projectId": "fixture-project", "workDir": tmp_path}
        )
        db.execute("DELETE FROM item")
        db.commit()
    [part] = capture["parts"]
    assert part["kind"] == "database" and part["meta"]["engine"] == "sqlite"
    assert part["path"].startswith("database/sqlite/%2F") and part["path"].endswith(
        "fixture%20project.sqlite.sql"
    )
    restore = materialize(tmp_path / "parts", capture)
    await sqlite.restore(restore)
    await sqlite.restore(restore)
    with closing(sqlite3.connect(database)) as db:
        assert db.execute("SELECT * FROM item").fetchone() == (
            7,
            "Molecule 🌐",
            b"\x00\xff",
        )
        db.execute("INSERT INTO item VALUES (?, ?, ?)", (9, "New", b"test"))
        assert db.execute("SELECT name FROM events").fetchall() == [
            ("Molecule 🌐",),
            ("New",),
        ]
    previous = database.read_bytes()
    restore["partPath"](part["path"]).write_text("BEGIN; CREATE TABLE broken")
    with pytest.raises(ValueError, match="SQLite could not restore"):
        await sqlite.restore(restore)
    assert database.read_bytes() == previous
    changed = {
        **restore,
        "records": [{**capture["records"][0], "id": str(tmp_path / "other.sqlite")}],
    }
    with pytest.raises(ValueError, match="unexpected or duplicate"):
        await sqlite.restore(changed)
    invalid = SQLiteExternalState(
        lambda _: [str(database), str(tmp_path / "missing.sqlite")]
    )
    with pytest.raises(FileNotFoundError):
        await invalid.capture({"projectId": "fixture-project", "workDir": tmp_path})


async def test_duckdb_archive_captures_main_and_wal_and_replays(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    database = tmp_path / "fixture.duckdb"
    with closing(duckdb.connect(str(database))) as db:
        db.execute("CREATE TABLE sample(uid INTEGER, label VARCHAR)")
        db.execute("INSERT INTO sample VALUES (3, 'checkpoint')")
        db.execute("CHECKPOINT")
        db.execute("INSERT INTO sample VALUES (4, 'wal')")
        provider = DuckDBExternalState(lambda _: [str(database)])
        capture = await provider.capture(
            {"projectId": "fixture-project", "workDir": tmp_path}
        )
        assert [record["id"] for record in capture["records"]] == [
            str(database),
            str(database) + ".wal",
        ]
        db.execute("DELETE FROM sample")
    await provider.restore(materialize(tmp_path / "parts", capture))
    with closing(duckdb.connect(str(database))) as db:
        assert db.execute("SELECT * FROM sample ORDER BY uid").fetchall() == [
            (3, "checkpoint"),
            (4, "wal"),
        ]
    closed = await provider.capture(
        {"projectId": "fixture-project", "workDir": tmp_path}
    )
    assert len(closed["records"]) == 1
    stale = Path(str(database) + ".wal")
    stale.write_bytes(b"stale")
    await provider.restore(materialize(tmp_path / "closed-parts", closed))
    assert not stale.exists()
