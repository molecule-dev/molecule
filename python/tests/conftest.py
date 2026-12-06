"""Database fixtures shared by resource contract tests."""

import os
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.sqlite import SQLitePool


@pytest.fixture(params=["sqlite", "postgresql"])
async def resource_database(request):
    if request.param == "sqlite":
        yield SQLitePool(":memory:")
        return
    url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_POSTGRESQL_URL is required for live resource checks")
    import asyncpg

    from molecule_api.bonds.postgresql import PostgreSQLPool

    connection = await asyncpg.connect(url)
    schema = f"test_{uuid4().hex}"
    await connection.execute(f"CREATE SCHEMA {schema}")
    try:
        parts = urlsplit(url)
        query = urlencode([*parse_qsl(parts.query), ("search_path", schema)])
        yield PostgreSQLPool(urlunsplit(parts._replace(query=query)))
    finally:
        await connection.execute(f"DROP SCHEMA {schema} CASCADE")
        await connection.close()
