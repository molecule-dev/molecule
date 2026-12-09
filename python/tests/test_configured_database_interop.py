"""Exercise the configured local database bonds across Python and TypeScript."""

import os
import secrets
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.migrations import MIGRATION_LEDGER, create_migrator
from molecule_api.server import DEVICE, USER, create_app

pytestmark = pytest.mark.skipif(
    os.getenv("MOLECULE_TEST_CONFIGURED_DATABASE_INTEROP") != "1",
    reason="Configured local database interoperability checks are opt-in",
)

_ROOT = Path(__file__).resolve().parents[2]
_SQL_FIXTURE = "MOLECULE_TEST_CONFIGURED_DATABASE_JS_DIR"

_NODE_MIGRATE = """
    process.env[data.engine === 'mysql' ? 'MYSQL_URL' : 'DATABASE_URL'] = data.url;
    await provider.createMigrator(data.migrations)();
    console.log(JSON.stringify({migrated:true}));
"""

_NODE_EXCHANGE = """
    const pool = provider.createPool({connectionString:data.url});
    try {
        const existing = (await pool.query(data.select)).rows;
        await pool.query(data.insert, [2, {source:'typescript'}, true]);
        const transaction = await pool.transaction();
        await transaction.query(data.insert, [3, {source:'rolled back'}, true]);
        await transaction.rollback();
        const final = (await pool.query(data.select)).rows;
        console.log(JSON.stringify({existing, final}));
    } finally { await pool.end(); }
"""

_NODE_AUTH = """
    const {randomUUID} = await import('node:crypto');
    const {setAsyncProvider} = await import('@molecule/api-jwt/session.js');
    const jwt = (await loadApiProvider('bonds/jwt/jsonwebtoken', fixtures, 'provider')).provider;
    setAsyncProvider({
        signAsync: async claims => jwt.sign(claims, {algorithm:'HS256', expiresIn:600}, data.key),
        verifyAsync: async token => jwt.verify(token, {algorithms:['HS256']}, data.key),
        decode: token => jwt.decode(token),
    });
    const {setPool, setStore, findById} = await import('@molecule/api-database');
    const {bond} = await import('@molecule/api-bond');
    const {deviceService} = await loadApiProvider('resources/device', fixtures, 'service');
    const {verifyMiddleware} = await loadApiProvider('resources/user', fixtures, 'authorization');
    const pool = provider.createPool({connectionString:data.url});
    setPool(pool);
    setStore(provider.createStore(pool));
    bond('device', deviceService);
    const verify = verifyMiddleware({scheme:'Bearer', shouldRefreshSession:() => false});
    try {
        const req = {headers:{authorization:'Bearer ' + data.token}, cookies:{}, method:'GET'};
        const res = {locals:{}};
        await verify(req, res, () => undefined);
        if (!res.locals.session) {
            console.log(JSON.stringify({active:false}));
        } else {
            const {deviceId, userId} = res.locals.session;
            const user = await findById('users', userId);
            const device = await findById('devices', deviceId);
            const accountMatches = user?.username === data.username && device?.userId === userId;
            if (data.revoke) {
                await deviceService.delete(deviceId);
                console.log(JSON.stringify({active:true, accountMatches, revoked:!(await deviceService.exists(deviceId))}));
            } else {
                const token = jwt.sign({id:randomUUID(), userId, deviceId}, {algorithm:'HS256', expiresIn:600}, data.key);
                console.log(JSON.stringify({active:true, accountMatches, token}));
            }
        }
    } finally { await pool.end(); }
"""

_NODE_VECTOR = """
    const store = provider.createProvider({connectionString:data.url});
    try {
        if (data.create) {
            await store.createCollection({name:data.collection, dimension:2, metric:'euclidean'});
            await store.upsert({collection:data.collection, records:[{id:'py-typescript', embedding:[1,0], metadata:{source:'typescript'}, content:'First'}]});
            console.log(JSON.stringify(await store.listCollections()));
        } else {
            const matches = await store.query({collection:data.collection, embedding:[0,1], filter:[{field:'source', operator:'eq', value:'python'}]});
            await store.delete({collection:data.collection, ids:['py-typescript']});
            console.log(JSON.stringify(matches));
        }
    } finally { await store.destroy(); }
"""

_NODE_SEARCH = """
    const database = await loadApiProvider('bonds/database/postgresql', fixtures);
    const {setPool} = await import('@molecule/api-database');
    const pool = database.createPool({connectionString:data.url});
    setPool(pool);
    const search = provider.createProvider({tablePrefix:'py_local_search_'});
    try {
        await search.createIndex(data.index, data.schema);
        const result = await search.search(data.index, data.query);
        await search.index(data.index, 'py-node', {title:'Node lamp', price:3, category:'Lighting'});
        await search.delete(data.index, 'py-python');
        console.log(JSON.stringify(result));
    } finally { await pool.end(); }
"""


@pytest.fixture
async def original_database_source(run_original_provider):
    fixture = os.getenv(_SQL_FIXTURE)
    if not fixture:
        pytest.fail(f"{_SQL_FIXTURE} must point to the pinned Node dependencies", pytrace=False)

    async def run(package, program, data, *, entry="index"):
        return await run_original_provider(
            package, program, data, fixtures=(fixture,), entry=entry
        )

    return run


def _check(condition, detail):
    if not condition:
        pytest.fail(detail, pytrace=False)


@contextmanager
def _safe_errors(binding):
    try:
        yield
    except Exception as error:
        pytest.fail(f"{binding} database probe failed ({type(error).__name__})", pytrace=False)


def _local_binding(binding, schemes):
    parsed = urlsplit(os.getenv(binding, ""))
    _check(parsed.scheme in schemes and parsed.hostname in {"localhost", "127.0.0.1", "::1"},
           f"{binding} must point to a loopback test database")
    _check(not parsed.query and not parsed.fragment, f"{binding} cannot override URL options")
    return parsed


def _with_database(parsed, database):
    return urlunsplit(parsed._replace(path=f"/{database}"))


@asynccontextmanager
async def _disposable_database(parsed, engine, pool_factory):
    name = f"py-db-interop-{uuid4().hex}"
    if engine == "postgresql":
        admin = pool_factory(_with_database(parsed, "postgres"))
        drop = f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'
    else:
        admin = pool_factory(_with_database(parsed, "mysql"))
        drop = f'DROP DATABASE IF EXISTS `{name}`'
    try:
        yield _with_database(parsed, name)
    finally:
        try:
            await admin.query(drop)
        finally:
            await admin.close()


def _copy_auth_migrations(directory):
    for name in ("devices", "users", "usersSecrets"):
        resource = "device" if name == "devices" else "user"
        source = (_ROOT / f"packages/api/resources/{resource}/src/__setup__/{name}.sql").read_bytes()
        packaged = (_ROOT / f"python/src/molecule_api/schemas/{name}.sql").read_bytes()
        _check(source == packaged, f"TypeScript and Python {name} schemas differ")
        (directory / f"py-{name}.sql").write_bytes(source)


async def _verify_sessions(engine, url, pool_factory, original):
    key = secrets.token_hex(32)
    registry = BondRegistry()
    registry.bond("database", pool_factory(url))
    registry.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    registry.bond("password", BcryptPassword(4))
    app = create_app(registry, [USER, DEVICE], migrate=False)
    credentials = {"username": f"py-{uuid4().hex[:12]}", "password": "valid-test-password"}
    package = f"bonds/database/{engine}"
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://local.test") as client,
    ):
        signup = await client.post("/api/users", json=credentials)
        _check(signup.status_code == 201, "Python signup should return 201")
        token = signup.json()["accessToken"]
        profile = await client.get("/api/users/me")
        _check(profile.status_code == 200 and "accessToken" not in profile.json(), "Python cookie restore failed")
        args = {"key": key, "url": url, "username": credentials["username"], "token": token}
        signed = await original(package, _NODE_AUTH, args)
        _check(signed.get("active") and signed.get("accountMatches"), "TypeScript could not use Python's session and rows")
        node_token = signed["token"]
        verified = await client.get("/api/users/me", headers={"Authorization": f"Bearer {node_token}"})
        _check(verified.status_code == 200, "Python could not verify the TypeScript session")
        revoked = await original(package, _NODE_AUTH, {**args, "revoke": True})
        _check(revoked == {"active": True, "accountMatches": True, "revoked": True}, "TypeScript could not revoke the device")
        for revoked_token in (token, node_token):
            response = await client.get("/api/users/me", headers={"Authorization": f"Bearer {revoked_token}"})
            _check(response.status_code == 401, "Python accepted a revoked device")
        client.cookies.clear()
        bad = await client.post("/api/users/log-in", json={**credentials, "password": "invalid-password"})
        _check(bad.status_code == 403, "Python accepted invalid sign-in credentials")
        response = await client.post("/api/users/log-in", json=credentials)
        _check(response.status_code == 200, "Python could not sign in after device revocation")
        new_payload = {**args, "token": response.json()["accessToken"]}
        logout = await client.post("/api/users/logout")
        _check(logout.status_code == 200, "Python signout failed")
        _check(await original(package, _NODE_AUTH, new_payload) == {"active": False},
               "TypeScript accepted a Python-revoked device")


async def _verify_database(binding, engine, pool_factory, directory, original):
    parsed = _local_binding(binding, {"mysql"} if engine == "mysql" else {"postgresql", "postgres"})
    base_pool = pool_factory(os.environ[binding])
    try:
        version = str((await base_pool.query("SELECT VERSION() AS version")).rows[0]["version"])
        _check(bool(version), f"{binding} version query returned no version")
    finally:
        await base_pool.close()
    directory.mkdir()
    _copy_auth_migrations(directory)
    async with _disposable_database(parsed, engine, pool_factory) as url:
        pool = pool_factory(url)
        json_type = "JSON" if engine == "mysql" else "JSONB"
        (directory / "py-wire-01.sql").write_text(
            f'CREATE TABLE "py-wire" (id INT PRIMARY KEY, payload {json_type}, enabled BOOLEAN);'
        )
        package = f"bonds/database/{engine}"
        args = {"url": url, "engine": engine, "migrations": str(directory)}
        try:
            await original(package, _NODE_MIGRATE, args, entry="migrator")
            migrate = create_migrator(pool, directory)
            await migrate()
            (directory / "py-wire-02.sql").write_text(
                'ALTER TABLE "py-wire" ADD COLUMN optional_note TEXT; '
                'INSERT INTO "py-wire" (id, payload, enabled) VALUES (1, \'{"source":"python"}\', TRUE);'
            )
            await migrate()
            await original(package, _NODE_MIGRATE, args, entry="migrator")
            rows = (await pool.query(f'SELECT file FROM "{MIGRATION_LEDGER}"')).rows
            _check({row["file"] for row in rows} == {path.name for path in directory.iterdir()},
                   "TypeScript and Python did not preserve the same migration ledger")
            select = 'SELECT id, payload, enabled FROM "py-wire" ORDER BY id'
            insert = 'INSERT INTO "py-wire" (id, payload, enabled) VALUES ($1, $2, $3)'
            quote = "`" if engine == "mysql" else '"'
            existing = [{"id": 1, "payload": {"source": "python"}, "enabled": True}]
            exchanged = await original(package, _NODE_EXCHANGE, {
                **args, "select": select.replace('"', quote), "insert": insert.replace('"', quote),
            })
            expected = existing + [{"id": 2, "payload": {"source": "typescript"}, "enabled": True}]
            _check(exchanged == {"existing": existing, "final": expected}, "Node rows or transaction rollback differ")
            _check((await pool.query(select)).rows == expected, "Python did not observe the same typed rows")
        finally:
            await pool.close()
        await _verify_sessions(engine, url, pool_factory, original)
    return parsed


async def test_configured_postgresql_database_interop(tmp_path, original_database_source):
    from molecule_api.bonds.postgresql import PostgreSQLPool

    for binding in ("DATABASE_URL", "MOLECULE_TEST_POSTGRESQL_URL"):
        with _safe_errors(binding):
            await _verify_database(binding, "postgresql", PostgreSQLPool, tmp_path / binding, original_database_source)


async def test_configured_mysql_database_interop(tmp_path, original_database_source):
    from molecule_api.bonds.mysql import MySqlPool

    for binding in ("MYSQL_URL", "MOLECULE_TEST_MYSQL_URL"):
        with _safe_errors(binding):
            parsed = await _verify_database(binding, "mysql", MySqlPool, tmp_path / binding, original_database_source)
            async with _disposable_database(parsed, "mysql", MySqlPool) as url:
                pool = MySqlPool(url)
                root = tmp_path / f"{binding}-python-first"
                root.mkdir()
                try:
                    (root / "py-1.sql").write_text('CREATE TABLE "py-timestamps" (id INT PRIMARY KEY)')
                    migrate = create_migrator(pool, root)
                    await migrate()
                    (root / "py-2.sql").write_text('INSERT INTO "py-timestamps" VALUES (2)')
                    await original_database_source("bonds/database/mysql", _NODE_MIGRATE, {
                        "url": url, "engine": "mysql", "migrations": str(root),
                    }, entry="migrator")
                    await migrate()
                    rows = (await pool.query(f'SELECT file, applied_at FROM "{MIGRATION_LEDGER}" ORDER BY file')).rows
                    _check([row["file"] for row in rows] == ["py-1.sql", "py-2.sql"], "Python-created ledger files differ")
                    _check(all(isinstance(row["applied_at"], datetime) for row in rows), "Python-created ledger timestamps differ")
                    _check((await pool.query('SELECT id FROM "py-timestamps"')).rows == [{"id": 2}],
                           "TypeScript migration did not run exactly once")
                finally:
                    await pool.close()


async def test_configured_pgvector_interop(original_database_source):
    from molecule_api.bonds.pgvector_store import PgvectorStore
    from molecule_api.bonds.postgresql import PostgreSQLPool

    binding = "MOLECULE_TEST_PGVECTOR_URL"
    with _safe_errors(binding):
        parsed = _local_binding(binding, {"postgresql", "postgres"})
        async with _disposable_database(parsed, "postgresql", PostgreSQLPool) as url:
            pool = PostgreSQLPool(url)
            try:
                await pool.open_for_migrations()
                ext = await pool.query("SELECT 1 FROM pg_extension WHERE extname='vector'")
                _check(not ext.rows, "A pgvector extension was already installed in the new database")
            finally:
                await pool.close()
            native = PgvectorStore(connection_string=url)
            collection = f"py-docs-{uuid4().hex[:12]}"
            args = {"url": url, "collection": collection}
            package = "bonds/ai-vector-store/pgvector"
            try:
                created = await original_database_source(package, _NODE_VECTOR, {**args, "create": True})
                _check(created == [collection], "TypeScript could not initialize pgvector and create a collection")
                item = {"id": "py-typescript", "embedding": [1, 0], "metadata": {"source": "typescript"}, "content": "First"}
                existing = await native.fetch({"collection": collection, "ids": ["py-typescript"]})
                _check(existing == [item], "Python could not read the TypeScript vector")
                row = {"id": "py-python", "embedding": [0, 1], "metadata": {"source": "python"}, "content": "Second"}
                await native.upsert({"collection": collection, "records": [row]})
                result = await original_database_source(package, _NODE_VECTOR, {**args, "create": False})
                _check(result == [{"record": row, "score": 1}], "TypeScript did not rank the Python vector")
                _check(not await native.fetch({"collection": collection, "ids": ["py-typescript"]}),
                       "Python did not observe TypeScript vector deletion")
                await native.delete_collection(collection)
                _check(not await native.list_collections(), "The test collection was not deleted")
            finally:
                await native.close()


async def test_configured_postgresql_search_interop(original_database_source):
    from molecule_api.bonds.postgresql import PostgreSQLPool
    from molecule_api.bonds.postgresql_search import PostgreSQLSearch

    binding = "MOLECULE_TEST_POSTGRESQL_URL"
    with _safe_errors(binding):
        parsed = _local_binding(binding, {"postgresql", "postgres"})
        async with _disposable_database(parsed, "postgresql", PostgreSQLPool) as url:
            pool = PostgreSQLPool(url)
            search = PostgreSQLSearch(pool, table_prefix="py_local_search_")
            name = f"py-search-{uuid4().hex[:12]}"
            schema = {"fields": {"title": "text", "price": "number"}}
            query = {"text": "desk lamp", "filters": {"category": "Lighting"}, "facets": ["category"], "highlight": True}
            try:
                await pool.open_for_migrations()
                await search.create_index(name, schema)
                await search.index(name, "py-python", {"title": "Desk lamp", "price": 9, "category": "Lighting"})
                python = await search.search(name, query)
                original = await original_database_source("bonds/search/postgres", _NODE_SEARCH, {
                    "url": url, "index": name, "schema": schema, "query": query,
                }, entry="provider")
                for result in (python, original):
                    _check(result.pop("processingTimeMs") >= 0 and result["total"] == 1,
                           "Full-text search did not match the live Python-indexed document")
                    for hit in result["hits"]:
                        hit["score"] = round(hit["score"], 6)
                _check(python == original, "TypeScript and Python search results, facets, or highlights differ")
                _check(await search.get_document(name, "py-python") is None, "Python did not observe TypeScript deletion")
                _check((await search.get_document(name, "py-node")) == {"title": "Node lamp", "price": 3, "category": "Lighting"},
                       "Python did not read the TypeScript-indexed document")
                await search.delete_index(name)
            finally:
                await pool.close()
