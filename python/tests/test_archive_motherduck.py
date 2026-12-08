"""MotherDuck project archive SQL and format checks with a local DuckDB fixture."""

import os
from contextlib import closing

import pytest

duckdb = pytest.importorskip("duckdb")

from molecule_api.bonds.archive_motherduck import MotherDuckExternalState


async def test_original_and_python_exchange_motherduck_exports(
    tmp_path, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_DUCKDB_JS_DIR")
    if not fixture:
        pytest.skip("The pinned native DuckDB Node client is required")
    source = tmp_path / "source.duckdb"
    python_db = tmp_path / "restored-python.duckdb"
    node_db = tmp_path / "restored-node.duckdb"
    python_parts = tmp_path / "python-parts"
    node_parts = tmp_path / "node-parts"
    token = "motherduck-protocol-fixture"
    with closing(duckdb.connect(str(source))) as db:
        db.execute(
            "CREATE TABLE project (id INTEGER, title VARCHAR, completed BOOLEAN)"
        )
        db.execute("INSERT INTO project VALUES (2, 'review', true), (3, NULL, false)")

    class LocalArchive(MotherDuckExternalState):
        def _connect(self, database, _token):
            assert database == "fixture"
            return duckdb.connect(str(source))

        def _import(self, database, _token, folder):
            assert database == "fixture"
            location = str(folder).replace("'", "''")
            with closing(duckdb.connect(str(python_db))) as db:
                db.execute(f"IMPORT DATABASE '{location}'")

    engine = LocalArchive(lambda _: ["md:fixture"], token=token)
    capture = await engine.capture({"projectId": "project", "workDir": tmp_path})
    for part in capture["parts"]:
        path = python_parts / part["path"]
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(part["content"])

    reference = await run_original_provider(
        "bonds/project-archive-external-state/motherduck",
        """
        const {DuckDBInstance} = await import('@duckdb/node-api');
        const fs = await import('node:fs/promises');
        const {dirname,join} = await import('node:path');
        const requests = [];
        DuckDBInstance.fromCache = async (name,config) => {
          if (config.motherduck_token!==data.token || !['md:fixture','md:'].includes(name)) {
            throw Error('unexpected fixture connection');
          }
          requests.push(name);
          const instance = await DuckDBInstance.create(name==='md:fixture'?data.source:data.destination);
          return {connect:async()=> {
            const connection=await instance.connect();
            return {
              run(sql) {
                if (name==='md:fixture') return connection.run(sql);
                const prefix = 'CREATE DATABASE IF NOT EXISTS "fixture"; USE "fixture"; ';
                if (!sql.startsWith(prefix) || !sql.slice(prefix.length).startsWith('IMPORT DATABASE ')) {
                  throw Error('unexpected fixture SQL');
                }
                return connection.run(sql.slice(prefix.length));
              },
              disconnectSync() { connection.disconnectSync(); },
            };
          }};
        };
        const engine = provider.createMotherduckExternalStateProvider({databases:()=>['fixture'],token:data.token});
        const exported = await engine.capture({projectId:'project',workDir:data.workDir});
        for (const part of exported.parts) {
          const path = join(data.nodeParts,part.path);
          await fs.mkdir(dirname(path),{recursive:true});
          await fs.writeFile(path,part.content);
        }
        await engine.restore({projectId:'project',records:data.records,partPath:part=>join(data.pythonParts,part)});
        let malformed = false;
        try {
          await engine.restore({projectId:'project',records:data.records.filter(record=>!record.id.endsWith('load.sql')),
            partPath:part=>join(data.pythonParts,part)});
        } catch (error) { malformed = /missing its schema or load script/.test(error.message); }
        process.stdout.write(JSON.stringify({
          requests, malformed,
          records:exported.records, parts:exported.parts.map(({content,...part})=>part),
        }));
        """,
        {
            "workDir": str(tmp_path),
            "source": str(source),
            "destination": str(node_db),
            "token": token,
            "nodeParts": str(node_parts),
            "pythonParts": str(python_parts),
            "records": capture["records"],
        },
        fixtures=(fixture,),
    )
    assert reference["requests"] == ["md:fixture", "md:"]
    assert reference["malformed"]
    assert reference["records"] == capture["records"]
    assert reference["parts"] == [
        {field: value for field, value in part.items() if field != "content"}
        for part in capture["parts"]
    ]
    await engine.restore(
        {
            "projectId": "project",
            "records": reference["records"],
            "partPath": lambda part: node_parts / part,
        }
    )
    for restored in (node_db, python_db):
        with closing(duckdb.connect(str(restored))) as db:
            assert db.execute("SELECT * FROM project ORDER BY id").fetchall() == [
                (2, "review", True),
                (3, None, False),
            ]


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
