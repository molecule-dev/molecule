"""Database fixtures shared by resource contract tests."""

import asyncio
import ipaddress
import json
import os
import secrets
import shutil
import ssl
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from molecule_api.bonds.sqlite import SQLitePool


@pytest.fixture
def loopback_tls(tmp_path):
    curve = ec.SECP256R1()
    key = ec.generate_private_key(curve)
    name = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, "Loopback Test Service"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Molecule Tests"),
        ]
    )
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(minutes=10))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    certificate_file, key_file = tmp_path / "loopback.crt", tmp_path / "loopback.key"
    certificate_file.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    key_file.chmod(0o600)
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(certificate_file, key_file)
    return server, ssl.create_default_context(cafile=str(certificate_file))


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


@pytest.fixture
def run_original_provider():
    async def run(package_path, program, payload, *, fixtures=()):
        node = shutil.which("node")
        loader = Path(__file__).with_name("node_api_provider.ts").resolve().as_uri()
        if not node:
            pytest.skip("Node is required to run the original Molecule provider")
        script = """
        import {readFileSync} from 'node:fs';
        const [loader, name, ...fixtures] = process.argv.slice(1);
        const {loadApiProvider} = await import(loader);
        const provider = await loadApiProvider(name, fixtures);
        const data = JSON.parse(readFileSync(0,'utf8'));
        """
        parents = [str(Path(path).resolve() / "package.json") for path in fixtures if path]
        child = await asyncio.create_subprocess_exec(
            node, "--experimental-transform-types", "--input-type=module", "-e",
            script + program, loader, package_path, *parents,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={"PATH": os.environ.get("PATH", os.defpath)},
        )
        try:
            lines, _ = await asyncio.wait_for(child.communicate(json.dumps(payload).encode()), 35)
        except TimeoutError:
            if child.returncode is None:
                child.kill()
                await child.wait()
            pytest.fail(f"The isolated Node {package_path} test timed out", pytrace=False)
        if child.returncode != 0 or not lines:
            pytest.fail(f"The original Node {package_path} contract probe failed", pytrace=False)
        return json.loads(lines.splitlines()[-1])

    return run


@pytest.fixture
def run_original_database(run_original_provider):
    async def run(provider, program, payload, *, fixtures=()):
        package_path = (
            "utilities/database-remote"
            if provider == "remote"
            else f"bonds/database/{provider}"
        )
        return await run_original_provider(
            package_path, program, payload, fixtures=fixtures
        )

    return run


@pytest.fixture
def compare_mounted_resource(resource_database, run_original_provider):
    async def compare(resource, router, schema, feature, cases):
        fixtures = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
        if not fixtures:
            pytest.skip(
                "The original Express and SQLite resource fixtures are required"
            )
        from httpx import ASGITransport, AsyncClient
        from molecule_api.bond import BondRegistry
        from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
        from molecule_api.server import USER, create_app

        prefix = f"/api/{resource}s"
        schema_file = (
            Path(__file__).resolve().parents[1] / "src/molecule_api/schemas" / schema
        )
        reference = await run_original_provider(
            f"resources/{resource}",
            """
            const sqlite = await import('@molecule/api-database-sqlite');
            const database = await import('@molecule/api-database');
            const {default: express} = await import('express');
            const pool = sqlite.createPool({path: ':memory:'});
            database.setPool(pool);
            database.setStore(sqlite.createStore(pool));
            for (const command of sqlite.translateDdlToSqlite(data.schema).split(';')) {
              if (command.trim()) await pool.query(command);
            }
            const personas = {
              owner: '11111111-2222-4555-8222-111111111111',
              observer: '22222222-3333-4555-8222-222222222222',
            };
            const app = express();
            app.use(express.json());
            app.use((req, res, next) => {
              const userId = personas[req.get('x-fixture-persona')];
              if (userId) res.locals.session = {userId};
              next();
            });
            if (data.router) {
              app.use(data.prefix, provider[data.router]());
            } else {
              for (const route of provider.routes) {
                const middlewares = (route.middlewares ?? []).map(name => {
                  if (name !== 'authenticate') throw new Error('Unknown fixture middleware ' + name);
                  return (_req, res, next) => {
                    if (res.locals.session) next();
                    else res.status(401).json({error: 'Unauthorized'});
                  };
                });
                app[route.method]('/api' + route.path, ...middlewares,
                  provider.requestHandlerMap[route.handler]);
              }
            }
            const server = app.listen(0, '127.0.0.1');
            await new Promise((resolve, reject) => {
              server.once('listening', resolve);
              server.once('error', reject);
            });
            let id = '';
            const result = [];
            try {
              for (const [method, path, persona, body] of data.cases) {
                const headers = {'x-fixture-persona': persona};
                if (body !== null) headers['content-type'] = 'application/json';
                const response = await fetch(
                  'http://127.0.0.1:' + server.address().port + data.prefix + path.replace(':id', id),
                  {method, headers, body: body !== null ? JSON.stringify(body) : undefined},
                );
                const document = response.status === 204 ? null : await response.json();
                if (method === 'POST' && path === '' && response.status === 201) id = document.id;
                result.push([response.status, document]);
              }
            } finally {
              await new Promise(resolve => server.close(resolve));
              await pool.end();
            }
            process.stdout.write(JSON.stringify(result));
            """,
            {
                "schema": schema_file.read_text(),
                "cases": cases,
                "prefix": prefix,
                "router": router,
            },
            fixtures=(fixtures,),
        )

        key = secrets.token_hex(32)
        bonds = BondRegistry()
        bonds.bond("database", resource_database)
        bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
        bonds.bond("password", BcryptPassword(4))
        app = create_app(bonds, [USER, feature])
        actual = []
        async with (
            app.router.lifespan_context(app),
            AsyncClient(
                transport=ASGITransport(app=app), base_url="http://fixture.test"
            ) as client,
        ):
            actors = {"none": {}}
            for persona in ("owner", "observer"):
                signup = await client.post(
                    "/api/users",
                    json={
                        "username": f"{resource}-fixture-{persona}",
                        "password": "valid-password",
                    },
                )
                assert signup.status_code == 201
                actors[persona] = {
                    "Authorization": "Bearer " + signup.json()["accessToken"]
                }
            client.cookies.clear()
            identifier = ""
            for method, path, persona, body in cases:
                response = await client.request(
                    method,
                    prefix + path.replace(":id", identifier),
                    headers=actors[persona],
                    json=body,
                )
                document = None if response.status_code == 204 else response.json()
                if method == "POST" and not path and response.status_code == 201:
                    identifier = document["id"]
                actual.append([response.status_code, document])
        for request, observed, expected in zip(cases, actual, reference, strict=True):
            assert _normalize_resource_fixture(observed) == _normalize_resource_fixture(
                expected
            ), tuple(request[:3])

    return compare


def _normalize_resource_fixture(value):
    if isinstance(value, list):
        if len(value) == 2 and value[0] == 401:
            return [401]
        return [_normalize_resource_fixture(item) for item in value]
    if isinstance(value, dict):
        return {
            name: _normalize_resource_fixture(item)
            for name, item in value.items()
            if name
            not in {
                "id",
                "owner_id",
                "medication_id",
                "user_id",
                "created_at",
                "updated_at",
                "userId",
                "createdAt",
                "updatedAt",
            }
        }
    return value
