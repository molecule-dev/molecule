"""PGlite native archive capture, integrity and restore through the real engine."""

import json
import os
from pathlib import Path

import pytest

pytest.importorskip("psycopg")

from molecule_api.bonds.archive_pglite import PGliteExternalState
from molecule_api.bonds.pglite import PGlitePool
from molecule_api.project import from_environment
from molecule_api.project_archive import ProjectArchives


async def test_pglite_archive_declares_memory_without_creating_a_dump(tmp_path):
    archive = PGliteExternalState(lambda _: ["memory://"])
    result = await archive.capture({"projectId": "memory", "workDir": tmp_path})
    assert result == {
        "parts": [],
        "records": [
            {"kind": "pglite", "id": "memory://", "detail": {"durable": False}}
        ],
    }
    await archive.restore(
        {
            "projectId": "memory",
            "records": result["records"],
            "partPath": lambda _: tmp_path,
        }
    )
    missing = PGliteExternalState(lambda _: [str(tmp_path / "missing-db")])
    with pytest.raises(ValueError, match="does not contain a database"):
        await missing.capture({"projectId": "fixture", "workDir": tmp_path})


async def test_live_pglite_archive_active_snapshot_and_native_reload(tmp_path):
    packages = os.getenv("PGLITE_NODE_PACKAGES")
    if not packages:
        pytest.skip("PGlite native packages are unavailable")
    state = tmp_path / "database with space"
    pool = PGlitePool(str(state), node_packages=packages)
    provider = PGliteExternalState(lambda _: ["memory://", str(state)])
    app = from_environment(
        pool,
        [],
        named_providers={"project-archive-external-state": {"pglite": provider}},
    )
    assert (
        ProjectArchives(app.state.bonds).get_external_state_provider("pglite")
        is provider
    )
    await pool.open()
    try:
        await pool.query(
            "CREATE TABLE projects (id SERIAL PRIMARY KEY, title TEXT NOT NULL)"
        )
        await pool.query("INSERT INTO projects(title) VALUES ('archived')")
        capture = await provider.capture({"projectId": "fixture", "workDir": tmp_path})
        [part] = capture["parts"]
        assert part["meta"]["format"] == "pglite-datadir-tar-gzip"
        assert part["content"].startswith(b"\x1f\x8b")
        assert part["path"].startswith("database/pglite/%2F") and part["path"].endswith(
            "database%20with%20space.tar.gz"
        )
        assert json.loads(capture["records"][1]["detail"]["tables"]) == {
            '"public"."projects"': "1",
            'sequence "public"."projects_id_seq"': "1",
        }
        assert (await pool.query("SELECT title FROM projects")).rows == [
            {"title": "archived"}
        ]
    finally:
        await pool.close()

    closed = await provider.capture({"projectId": "fixture", "workDir": tmp_path})
    assert (
        closed["records"][1]["detail"]["tables"]
        == capture["records"][1]["detail"]["tables"]
    )
    state.rename(tmp_path / "original")
    artifact = tmp_path / "captured.tar.gz"
    artifact.write_bytes(part["content"])
    restore = {
        "projectId": "fixture",
        "records": capture["records"],
        "partPath": lambda _: artifact,
    }

    artifact.write_bytes(part["content"] + b"changed")
    with pytest.raises(ValueError, match="checksum or byte size"):
        await provider.restore(restore)
    assert not state.exists()
    artifact.write_bytes(part["content"])
    await provider.restore(restore)
    with pytest.raises(ValueError, match="empty or absent"):
        await provider.restore(restore)
    restored = PGlitePool(str(state), node_packages=packages)
    await restored.open()
    try:
        assert (await restored.query("SELECT * FROM projects")).rows == [
            {"id": 1, "title": "archived"}
        ]
        assert (
            await restored.query(
                "INSERT INTO projects(title) VALUES ('after restore') RETURNING id"
            )
        ).rows == [{"id": 2}]
    finally:
        await restored.close()
    assert Path(state, "PG_VERSION").is_file()
