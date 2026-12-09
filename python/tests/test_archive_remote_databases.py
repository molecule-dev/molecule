"""Database dump client contracts and isolated database restore fixtures."""

import os
import shutil
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.archive_remote_databases import (
    MySQLExternalState,
    PostgreSQLExternalState,
    parse_mysql_connection,
    parse_postgresql_connection,
)


def restore_request(tmp_path, capture):
    [part] = capture["parts"]
    destination = tmp_path / "restore-data"
    destination.write_bytes(part["content"])
    return {
        "projectId": "archive-test",
        "records": capture["records"],
        "partPath": lambda _path: destination,
    }


def executable(path, text):
    path.write_text(f"#!{sys.executable}\n" + text)
    path.chmod(0o700)
    return str(path)


def test_database_archive_connection_credentials_stay_out_of_argument_lists():
    postgres = parse_postgresql_connection(
        "postgresql://fixture:fixture%20password@localhost:5432/sample?sslmode=require"
    )
    assert postgres.database == "sample" and postgres.arguments == ()
    assert postgres.environment["PGSSLMODE"] == "require"
    assert postgres.environment["PGPASSWORD"] == "fixture password"
    mysql = parse_mysql_connection(
        "mysql://fixture:fixture%20password@localhost:3306/sample"
    )
    assert mysql.database == "sample" and "--port=3306" in mysql.arguments
    assert mysql.environment == {"MYSQL_PWD": "fixture password"}
    assert "fixture password" not in repr(mysql) + repr(postgres)
    with pytest.raises(ValueError, match="must identify one database"):
        parse_postgresql_connection("postgresql://localhost/dbname%3Dsample")


async def test_archive_dump_tools_stream_whole_output_and_fail_closed(tmp_path):
    dump = executable(
        tmp_path / "dump-client",
        """import os, sys
assert '--single-transaction' in sys.argv and '--routines' in sys.argv and '--events' in sys.argv
assert sys.argv[-2:] == ['--', 'sample']
assert os.environ['MYSQL_PWD'] == 'fixture-password'
assert all('fixture-password' not in arg for arg in sys.argv)
sys.stdout.buffer.write(bytes(range(256)) * 10000)
""",
    )
    restore = executable(
        tmp_path / "restore-client",
        """import os, sys
assert '--binary-mode' in sys.argv and '--local-infile=0' in sys.argv
assert sys.argv[-2:] == ['--', 'sample']
assert os.environ['MYSQL_PWD'] == 'fixture-password'
assert sys.stdin.buffer.read() == bytes(range(256)) * 10000
""",
    )
    provider = MySQLExternalState(
        lambda _: ["mysql://user:fixture-password@server.test/sample"],
        dump=dump,
        restore=restore,
    )
    result = await provider.capture({"projectId": "archive-test", "workDir": tmp_path})
    assert result["records"] == [
        {"id": "sample", "kind": "mysql", "part": "database/mysql/sample.sql"}
    ]
    assert len(result["parts"][0]["content"]) == 2_560_000
    await provider.restore(restore_request(tmp_path, result))

    bad = executable(
        tmp_path / "failed-client",
        """import sys
sys.stdout.write('incomplete bytes')
sys.stderr.write('private diagnostic payload')
raise SystemExit(7)
""",
    )
    broken = PostgreSQLExternalState(
        lambda _: ["postgresql://fixture@server.test/sample"], dump=bad
    )
    with pytest.raises(RuntimeError, match="exited with status 7") as failed:
        await broken.capture({"projectId": "archive-test", "workDir": tmp_path})
    assert "private diagnostic payload" not in str(failed.value)
    with pytest.raises(ValueError, match="list or tuple"):
        await PostgreSQLExternalState(lambda _: None).capture(
            {"projectId": "archive-test", "workDir": tmp_path}
        )


def _tools(kind, dump, restore):
    directory = os.getenv(f"MOLECULE_TEST_ARCHIVE_{kind}_TOOLS")
    if directory:
        return str(Path(directory, dump)), str(Path(directory, restore))
    return shutil.which(dump), shutil.which(restore)


def _with_database(url, database):
    parsed = urlsplit(url)
    return urlunsplit(parsed._replace(path=f"/{database}"))


async def test_live_postgresql_archive_custom_dump_and_transactional_restore(tmp_path):
    url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    dump, restore = _tools("POSTGRESQL", "pg_dump", "pg_restore")
    if not url or not dump or not restore:
        pytest.skip("Live PostgreSQL archive tools and database are required")
    psycopg = pytest.importorskip("psycopg")
    from psycopg import sql

    name = "parity_archive_" + uuid4().hex
    target_url = _with_database(url, name)
    async with await psycopg.AsyncConnection.connect(url, autocommit=True) as admin:
        if not os.getenv("MOLECULE_TEST_ARCHIVE_POSTGRESQL_TOOLS"):
            import asyncio
            import subprocess

            version = await asyncio.to_thread(
                subprocess.check_output, [dump, "--version"], text=True
            )
            major = int(version.split()[-1].split(".", 1)[0])
            if major < admin.info.server_version // 10000:
                pytest.skip("pg_dump must support the live PostgreSQL server version")
        await admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        try:
            async with await psycopg.AsyncConnection.connect(target_url) as database:
                await database.execute(
                    "CREATE TABLE sample (id INTEGER PRIMARY KEY, body TEXT)"
                )
                await database.execute("INSERT INTO sample VALUES (1, 'archived')")
            provider = PostgreSQLExternalState(
                lambda _: [target_url], dump=dump, restore=restore
            )
            capture = await provider.capture(
                {"projectId": "archive-test", "workDir": tmp_path}
            )
            assert capture["parts"][0]["content"].startswith(b"PGDMP")
            async with await psycopg.AsyncConnection.connect(target_url) as database:
                await database.execute("DELETE FROM sample")
            await provider.restore(restore_request(tmp_path, capture))
            async with await psycopg.AsyncConnection.connect(target_url) as database:
                cursor = await database.execute("SELECT id, body FROM sample")
                assert await cursor.fetchall() == [(1, "archived")]
        finally:
            await admin.execute(
                sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name))
            )


async def test_live_mysql_archive_table_and_trigger_round_trip(tmp_path):
    url = os.getenv("MOLECULE_TEST_ARCHIVE_MYSQL_URL")
    dump, restore = _tools("MYSQL", "mysqldump", "mysql")
    if not url or not dump or not restore:
        pytest.skip("Live MySQL archive tools and database are required")
    aiomysql = pytest.importorskip("aiomysql")
    parsed = urlsplit(url)
    settings = {
        "host": parsed.hostname,
        "port": parsed.port or 3306,
        "user": unquote(parsed.username or ""),
        "password": unquote(parsed.password or ""),
        "autocommit": True,
    }
    name = "parity_archive_" + uuid4().hex
    async with aiomysql.connect(**settings) as admin, admin.cursor() as cursor:
        await cursor.execute(f"CREATE DATABASE `{name}`")
        try:
            async with (
                aiomysql.connect(**settings, db=name) as db,
                db.cursor() as table,
            ):
                await table.execute(
                    "CREATE TABLE sample (id INT PRIMARY KEY, body VARCHAR(255))"
                )
                await table.execute("CREATE TABLE audit (body VARCHAR(255))")
                await table.execute(
                    "CREATE TRIGGER log_sample AFTER INSERT ON sample FOR EACH ROW INSERT INTO audit VALUES (NEW.body)"
                )
                await table.execute("INSERT INTO sample VALUES (1, 'archived')")
            target = MySQLExternalState(
                lambda _: [_with_database(url, name)], dump=dump, restore=restore
            )
            capture = await target.capture(
                {"projectId": "archive-test", "workDir": tmp_path}
            )
            assert b"CREATE TABLE `sample`" in capture["parts"][0]["content"]
            async with (
                aiomysql.connect(**settings, db=name) as db,
                db.cursor() as table,
            ):
                await table.execute("DELETE FROM sample")
            await target.restore(restore_request(tmp_path, capture))
            async with (
                aiomysql.connect(**settings, db=name) as db,
                db.cursor() as table,
            ):
                await table.execute("SELECT id, body FROM sample")
                assert await table.fetchall() == ((1, "archived"),)
                await table.execute("INSERT INTO sample VALUES (2, 'restored trigger')")
                await table.execute("SELECT body FROM audit ORDER BY body")
                assert await table.fetchall() == (("archived",), ("restored trigger",))
        finally:
            await cursor.execute(f"DROP DATABASE `{name}`")
