"""MotherDuck project archive SQL and format checks with a local DuckDB fixture."""

from contextlib import closing

import pytest

duckdb = pytest.importorskip("duckdb")

from molecule_api.bonds.archive_motherduck import MotherDuckExternalState


async def test_motherduck_parquet_contract_and_project_scope(tmp_path):
    source = tmp_path / "fixture.duckdb"
    with closing(duckdb.connect(str(source))) as db:
        db.execute("CREATE TABLE project (id INTEGER, title VARCHAR)")
        db.execute("INSERT INTO project VALUES (3, 'fixture')")
    statements = []

    class Connection:
        def __init__(self, database):
            self.database = database
            self.handle = duckdb.connect(str(source)) if database else None

        def execute(self, query):
            statements.append((self.database, query.split()[0]))
            if query == 'CREATE DATABASE IF NOT EXISTS "fixture"':
                self.handle = duckdb.connect(str(source))
            elif query != 'USE "fixture"':
                self.handle.execute(query)

        def close(self):
            if self.handle:
                self.handle.close()

    class Fixture(MotherDuckExternalState):
        def _connect(self, database, token):
            assert (
                database in ("", "fixture") and token == "motherduck-protocol-fixture"
            )
            return Connection(database)

    provider = Fixture(lambda _: ["md:fixture"], token="motherduck-protocol-fixture")
    capture = await provider.capture({"projectId": "example", "workDir": tmp_path})
    parts = {part["meta"]["file"]: part for part in capture["parts"]}
    assert {"schema.sql", "load.sql"}.issubset(parts)
    assert sum(name.endswith(".parquet") for name in parts) == 1
    assert all(
        record["detail"] == {"database": "fixture"} for record in capture["records"]
    )
    root = tmp_path / "extracted"
    for part in capture["parts"]:
        destination = root / part["path"]
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(part["content"])
    source.unlink()
    request = {
        "projectId": "example",
        "records": capture["records"],
        "partPath": lambda name: root / name,
    }
    await provider.restore(request)
    assert statements == [
        ("fixture", "EXPORT"),
        ("", "CREATE"),
        ("", "USE"),
        ("", "IMPORT"),
    ]
    with closing(duckdb.connect(str(source))) as db:
        assert db.execute("SELECT id, title FROM project").fetchall() == [
            (3, "fixture")
        ]
    with pytest.raises(ValueError, match="unexpected MotherDuck"):
        await provider.restore(
            {
                **request,
                "records": [{**capture["records"][0], "detail": {"database": "other"}}],
            }
        )
    with pytest.raises(ValueError, match="missing its schema"):
        await provider.restore(
            {
                **request,
                "records": [
                    record
                    for record in capture["records"]
                    if not record["id"].endswith("schema.sql")
                ],
            }
        )


async def test_motherduck_archive_requires_declared_state_and_credentials(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("MOTHERDUCK_TOKEN", raising=False)
    monkeypatch.delenv("MOLECULE_ARCHIVE_MOTHERDUCK_DATABASES", raising=False)
    provider = MotherDuckExternalState.from_environment()
    request = {"projectId": "fixture", "workDir": tmp_path}
    with pytest.raises(ValueError, match="MOLECULE_ARCHIVE_MOTHERDUCK_DATABASES"):
        await provider.capture(request)
    monkeypatch.setenv(
        "MOLECULE_ARCHIVE_MOTHERDUCK_DATABASES", '{"fixture":["md:sample"]}'
    )
    with pytest.raises(ValueError, match="MOTHERDUCK_TOKEN"):
        await provider.capture(request)
