"""Database fixtures shared by resource contract tests."""

import asyncio
import ipaddress
import json
import os
import re
import secrets
import shutil
import ssl
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import httpx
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


@asynccontextmanager
async def isolated_resource_postgres(*, node=False):
    url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_POSTGRESQL_URL is required for live resource checks")
    import asyncpg

    connection = await asyncpg.connect(url)
    schema = f"test_{uuid4().hex}"
    await connection.execute(f"CREATE SCHEMA {schema}")
    try:
        parts = urlsplit(url)
        scope = (
            ("options", "-c search_path=" + schema) if node else ("search_path", schema)
        )
        query = urlencode([*parse_qsl(parts.query), scope])
        yield urlunsplit(parts._replace(query=query))
    finally:
        await connection.execute(f"DROP SCHEMA {schema} CASCADE")
        await connection.close()


@pytest.fixture(params=["sqlite", "postgresql"])
async def resource_database(request):
    if request.param == "sqlite":
        yield SQLitePool(":memory:")
        return
    from molecule_api.bonds.postgresql import PostgreSQLPool

    async with isolated_resource_postgres() as url:
        yield PostgreSQLPool(url)


@pytest.fixture
def run_original_provider():
    async def run(package_path, program, payload, *, fixtures=(), timeout=35, entry="index"):
        node = shutil.which("node")
        loader = Path(__file__).with_name("node_api_provider.ts").resolve().as_uri()
        if not node:
            pytest.skip("Node is required to run the original Molecule provider")
        script = """
        import {readFileSync} from 'node:fs';
        const [loader, name, entry, ...fixtures] = process.argv.slice(1);
        const {loadApiProvider} = await import(loader);
        const provider = await loadApiProvider(name, fixtures, entry);
        const data = JSON.parse(readFileSync(0,'utf8'));
        """
        parents = [
            str(Path(path).resolve() / "package.json") for path in fixtures if path
        ]
        child = await asyncio.create_subprocess_exec(
            node,
            "--experimental-transform-types",
            "--input-type=module",
            "-e",
            script + program,
            loader,
            package_path,
            entry,
            *parents,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={"PATH": os.environ.get("PATH", os.defpath)},
        )
        try:
            lines, _ = await asyncio.wait_for(
                child.communicate(json.dumps(payload).encode()), timeout
            )
        except TimeoutError:
            if child.returncode is None:
                child.kill()
                await child.wait()
            pytest.fail(
                f"The isolated Node {package_path} test timed out", pytrace=False
            )
        if child.returncode != 0 or not lines:
            pytest.fail(
                f"The original Node {package_path} contract probe failed", pytrace=False
            )
        return json.loads(lines.splitlines()[-1])

    return run


@pytest.fixture
def provider_http_fixture():
    @asynccontextmanager
    async def listen(handler):
        async def receive(reader, writer):
            try:
                request_line, *header_lines, _, _ = (
                    (await reader.readuntil(b"\r\n\r\n")).decode("ascii").split("\r\n")
                )
                method, path, _ = request_line.split(" ", 2)
                headers = httpx.Headers(
                    dict(line.split(": ", 1) for line in header_lines)
                )
                request = httpx.Request(
                    method,
                    f"http://loopback.test{path}",
                    headers=headers,
                    content=await reader.readexactly(
                        int(headers.get("content-length", 0))
                    ),
                )
                response = await handler(request)
                response.headers.update(
                    {
                        "content-length": str(len(response.content)),
                        "connection": "close",
                    }
                )
                writer.write(f"HTTP/1.1 {response.status_code} Fixture\r\n".encode())
                for name, value in response.headers.raw:
                    writer.write(name + b": " + value + b"\r\n")
                writer.write(b"\r\n" + response.content)
                await writer.drain()
            except asyncio.IncompleteReadError:
                return
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(receive, "127.0.0.1", 0)
        async with server:
            yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"

    return listen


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


_ORIGINAL_RESOURCE_DATABASE = r"""
            const backend = data.postgresUrl
              ? await import('@molecule/api-database-postgresql')
              : await import('@molecule/api-database-sqlite');
            const database = await import('@molecule/api-database');
            const pool = backend.createPool(data.postgresUrl
              ? {connectionString:data.postgresUrl} : {path:':memory:'});
            database.setPool(pool);
            database.setStore(backend.createStore(pool));
            const schema = data.schema.replace(/^\s*--.*$/gm, '');
            for (const original of schema.split(';')) {
              if (!original.trim()) continue;
              const command = data.postgresUrl ? original : backend.translateDdlToSqlite(original);
              try { await pool.query(command); }
              catch (error) {
                if (data.postgresUrl || !/ADD COLUMN IF NOT EXISTS\b/i.test(original) ||
                    !String(error.message).includes('duplicate column name:')) throw error;
              }
            }
            """


@pytest.fixture
def run_original_resource_database(resource_database, run_original_provider):
    async def run(
        resource, program, schema, payload, *, same_database_engine=True, entry="index"
    ):
        fixtures = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
        if not fixtures:
            pytest.skip("The original Molecule resource fixtures are required")
        schema_dir = Path(__file__).resolve().parents[1] / "src/molecule_api/schemas"
        schema_names = (schema,) if isinstance(schema, str) else schema
        setup = "\n".join((schema_dir / file).read_text() for file in schema_names)
        async with AsyncExitStack() as scopes:
            postgres_url = None
            if same_database_engine and resource_database.provider == "postgresql":
                postgres_url = await scopes.enter_async_context(
                    isolated_resource_postgres(node=True)
                )
            return await run_original_provider(
                f"resources/{resource}",
                _ORIGINAL_RESOURCE_DATABASE + program,
                {
                    **payload,
                    "schema": setup,
                    "postgresUrl": postgres_url,
                },
                fixtures=(fixtures,),
                entry=entry,
            )

    return run


@pytest.fixture
def compare_mounted_resource(resource_database, run_original_resource_database):
    async def compare(
        resource,
        router,
        schema,
        feature,
        cases,
        *,
        moderation_bond=None,
        same_database_engine=False,
        path_prefix=None,
        administration_permission=None,
        generated_timestamps=(),
        canonical_participants=False,
        original_public_profiles=False,
        original_scaffold_router=False,
        original_scaffold_features=(),
        additional_features=(),
        fixture_rows=(),
        order_merchant_after=None,
        signup_fields=None,
    ):
        from httpx import ASGITransport, AsyncClient
        from molecule_api.bond import BondRegistry
        from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
        from molecule_api.server import USER, create_app

        prefix = f"/api/{resource}s" if path_prefix is None else "/api" + path_prefix
        reference_script = r"""
            const {default: express} = await import('express');
            const personas = {
              owner: '11111111-2222-4555-8222-111111111111',
              observer: '22222222-3333-4555-8222-222222222222',
            };
            if (data.moderation || data.permission || data.merchantAfter !== null) personas.moderator = '33333333-4444-4555-8222-333333333333';
            if (data.canonicalParticipants || data.signupFields.outsider) personas.outsider = '44444444-5555-4555-8222-444444444444';
            if (data.publicProfiles || Object.keys(data.signupFields).length > 0) {
              const {create, findMany} = await import('@molecule/api-database');
              for (const [persona, id] of Object.entries(personas)) {
                await create('users', {id, username:`${data.resource}-fixture-${persona}`, ...data.signupFields[persona]});
              }
              if (data.publicProfiles) globalThis[Symbol.for('@molecule/api-resource/public-profiles')] = async userIds => {
                const rows = await findMany('users', {
                  where:[{field:'id',operator:'in',value:userIds}],
                  select:['id','username','name','avatar','bio'],
                });
                return new Map(rows.map(row => [row.id, row]));
              };
            }
            for (const [table, fields] of data.rows) {
              const {create} = await import('@molecule/api-database');
              await create(table, Object.fromEntries(Object.entries(fields).map(([key, value]) => [
                key, typeof value === 'string' && value.startsWith(':')
                  ? (personas[value.slice(1)] ?? value) : value,
              ])));
            }
            const app = express();
            app.use(express.json());
            app.use((req, res, next) => {
              const persona = req.get('x-fixture-persona');
              const userId = personas[persona];
              if (userId) res.locals.session = {userId};
              if (persona === 'moderator' && data.permission) {
                res.locals.session.permissions = [data.permission];
              }
              next();
            });
            if (data.scaffoldRouter) {
              const {registerHooks} = await import('node:module');
              const root = new URL(`../../packages/api/resources/${data.resource}/`, loader);
              const {name} = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
              const source = new URL('src/scaffold-router.ts', root);
              registerHooks({resolve(specifier, context, next) {
                if (context.parentURL === source.href && specifier === name) {
                  return {shortCircuit:true, url:new URL('src/index.ts', root).href};
                }
                return next(specifier, context);
              }});
              const scaffold = await import(source);
              for (const feature of data.scaffoldFeatures) {
                app.use('/api', scaffold[feature]);
              }
              app.use('/api', scaffold.default);
            } else if (data.router) {
              const opts = data.moderation ? {isModeratorFor: user => user === personas.moderator} : undefined;
              app.use(data.prefix, provider[data.router](opts));
            } else {
              for (const route of provider.routes) {
                const middlewares = (route.middlewares ?? []).map(name => {
                  if (data.permission && provider.requestHandlerMap[name] && name !== 'authenticate') {
                    return (req, res, next) => provider.requestHandlerMap[name](req, res, error => {
                      if (!error) return next();
                      const authenticated = Boolean(res.locals.session);
                      res.status(authenticated ? 403 : 401).json({
                        error:String(error),
                        errorKey:authenticated ? data.permission.split(':')[0] + '.error.forbidden'
                          : 'resource.error.unauthorized',
                      });
                    });
                  }
                  if (name.startsWith('rateLimit') && provider.requestHandlerMap[name]) {
                    return provider.requestHandlerMap[name];
                  }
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
            const ids = {...personas};
            const result = [];
            try {
              for (const [index, [method, path, persona, raw, capture]] of data.cases.entries()) {
                if (index === data.merchantAfter) {
                  provider.setOrderMerchantAuthorizer((_row, userId) => userId === personas.moderator);
                }
                const body = raw && !Array.isArray(raw) && typeof raw === 'object'
                  ? Object.fromEntries(Object.entries(raw).map(([key, value]) =>
                      [key, typeof value === 'string' && value.startsWith(':') ? ids[value.slice(1)] ?? value : value]))
                  : raw;
                const headers = {'x-fixture-persona': persona};
                if (body !== null) headers['content-type'] = 'application/json';
                const response = await fetch(
                  'http://127.0.0.1:' + server.address().port + data.prefix + path.replace(/:([a-z][a-z0-9]*)\b/g, (match, key) => ids[key] ?? match),
                  {method, headers, body: body !== null ? JSON.stringify(body) : undefined},
                );
                const type = response.headers.get('content-type') ?? '';
                const document = type.includes('application/json') ? await response.json() : null;
                if (response.status === 201 && (capture || method === 'POST' && path === '')) {
                  const fields = capture && typeof capture === 'object' ? capture : {[capture ?? 'id']:'id'};
                  for (const [label,field] of Object.entries(fields)) ids[label] = document[field];
                }
                result.push([response.status, document]);
              }
            } finally {
              await new Promise(resolve => server.close(resolve));
              await pool.end();
            }
            process.stdout.write(JSON.stringify({result, ids}));
            """
        reference = await run_original_resource_database(
            resource,
            reference_script,
            schema,
            {
                "cases": cases,
                "resource": resource,
                "prefix": prefix,
                "router": router,
                "moderation": moderation_bond is not None,
                "permission": administration_permission,
                "canonicalParticipants": canonical_participants,
                "publicProfiles": original_public_profiles,
                "scaffoldRouter": original_scaffold_router,
                "scaffoldFeatures": original_scaffold_features,
                "rows": fixture_rows,
                "merchantAfter": order_merchant_after,
                "signupFields": signup_fields or {},
            },
            same_database_engine=same_database_engine,
        )

        key = secrets.token_hex(32)
        bonds = BondRegistry()
        bonds.bond("database", resource_database)
        bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
        bonds.bond("password", BcryptPassword(4))
        moderators = set()
        if moderation_bond:
            bonds.bond(moderation_bond, moderators.__contains__)
        app = create_app(bonds, [USER, feature, *additional_features])
        actual = []
        identifiers = {}
        async with (
            app.router.lifespan_context(app),
            AsyncClient(
                transport=ASGITransport(app=app), base_url="http://fixture.test"
            ) as client,
        ):
            actors = {"none": {}}
            personas = ["owner", "observer"]
            if moderation_bond or administration_permission or order_merchant_after is not None:
                personas.append("moderator")
            if canonical_participants or "outsider" in (signup_fields or {}):
                personas.append("outsider")
            for persona in personas:
                signup = await client.post(
                    "/api/users",
                    json={
                        "username": f"{resource}-fixture-{persona}",
                        "password": "valid-password",
                        **(signup_fields or {}).get(persona, {}),
                    },
                )
                assert signup.status_code == 201
                account = signup.json()
                identifiers[persona] = account["props"]["id"]
                token = account["accessToken"]
                if persona == "moderator" and administration_permission:
                    jwt = bonds.require("jwt", as_type=JwtSessionTokens)
                    claims = jwt.verify(token)
                    token = jwt.sign(
                        {**claims, "permissions": [administration_permission]}, 300
                    )
                actors[persona] = {"Authorization": "Bearer " + token}
                if persona == "moderator":
                    moderators.add(identifiers[persona])
            if (
                canonical_participants
                and identifiers["owner"] > identifiers["observer"]
            ):
                for identities in (identifiers, actors):
                    identities["owner"], identities["observer"] = (
                        identities["observer"],
                        identities["owner"],
                    )
            client.cookies.clear()
            for table, fields in fixture_rows:
                await app.state.store.create(
                    table,
                    {
                        key: identifiers.get(value[1:], value)
                        if isinstance(value, str) and value.startswith(":")
                        else value
                        for key, value in fields.items()
                    },
                )
            for index, (method, path, persona, body, *capture) in enumerate(cases):
                if index == order_merchant_after:
                    from molecule_api.resources.orders import (
                        set_order_merchant_authorizer,
                    )

                    set_order_merchant_authorizer(
                        bonds, lambda _row, user_id, _request: user_id == identifiers["moderator"]
                    )
                path_with_ids = re.sub(
                    r":([a-z][a-z0-9]*)\b",
                    lambda match: identifiers.get(match[1], match[0]),
                    path,
                )
                if isinstance(body, dict):
                    body = {
                        field: identifiers.get(value[1:], value)
                        if isinstance(value, str) and value.startswith(":")
                        else value
                        for field, value in body.items()
                    }
                response = await client.request(
                    method,
                    prefix + path_with_ids,
                    headers=actors[persona],
                    json=body,
                )
                document = None if response.status_code == 204 else response.json()
                target = capture[0] if capture else None
                if response.status_code == 201 and (
                    target or method == "POST" and not path
                ):
                    fields = target if isinstance(target, dict) else {target or "id": "id"}
                    for label, field in fields.items():
                        identifiers[label] = document[field]
                actual.append([response.status_code, document])
        actual_ids = {value: ":" + name for name, value in identifiers.items()}
        expected_ids = {value: ":" + name for name, value in reference["ids"].items()}
        for request, observed, expected in zip(
            cases, actual, reference["result"], strict=True
        ):
            assert _normalize_resource_fixture(
                observed, actual_ids, generated_timestamps
            ) == _normalize_resource_fixture(
                expected, expected_ids, generated_timestamps
            ), tuple(request[:3])

    return compare


def _normalize_resource_fixture(value, identifiers, generated_timestamps=()):
    if isinstance(value, str):
        return identifiers.get(value, value)
    if isinstance(value, list):
        if len(value) == 2 and value[0] == 401:
            return [401]
        return [
            _normalize_resource_fixture(item, identifiers, generated_timestamps)
            for item in value
        ]
    if isinstance(value, dict):
        return {
            name: (
                datetime.fromisoformat(item).utcoffset()
                if name in generated_timestamps and item is not None
                else _normalize_resource_fixture(
                    item, identifiers, generated_timestamps
                )
            )
            for name, item in value.items()
            if name
            not in {
                "id",
                "owner_id",
                "medication_id",
                "user_id",
                "created_at",
                "updated_at",
                "last_activity_at",
                "userId",
                "createdAt",
                "updatedAt",
                "postedAt",
            }
        }
    return value
