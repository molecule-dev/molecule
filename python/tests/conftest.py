"""Database fixtures shared by resource contract tests."""

import asyncio
import ipaddress
import json
import os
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
def run_original_database():
    async def run(provider, program, payload, *, fixtures=()):
        node = shutil.which("node")
        repo = Path(__file__).resolve().parents[2]
        root = repo / "packages/api/bonds/database"
        if not node:
            pytest.skip("Node is required to run the original database provider")
        script = """
        import {existsSync, readFileSync} from 'node:fs';
        import {registerHooks} from 'node:module';
        import {pathToFileURL} from 'node:url';
        const [source, ...fixtures] = process.argv.slice(1);
        const parents = fixtures.map(file => pathToFileURL(file).href);
        registerHooks({resolve(name, context, next) {
          if (name.startsWith('@molecule/api-database-duckdb/') && name.endsWith('.js')) {
            const file = name.split('/').at(-1).replace(/\\.js$/, '.ts');
            return {shortCircuit:true,url:new URL(`../../duckdb/src/${file}`, source).href};
          }
          if (name.startsWith('.') && name.endsWith('.js') && context.parentURL?.startsWith('file:')) {
            const location = new URL(name.replace(/\\.js$/, '.ts'), context.parentURL);
            if (existsSync(location)) return {shortCircuit:true,url:location.href};
          }
          if (!name.startsWith('.') && !name.includes(':')) {
            for (const parentURL of parents) {
              try { return next(name,{...context,parentURL}); }
              catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; }
            }
          }
          return next(name,context);
        }});
        const provider = await import(source);
        const data = JSON.parse(readFileSync(0,'utf8'));
        """
        source = (root / provider / "src/index.ts").as_uri()
        parents = [str(Path(path).resolve() / "package.json") for path in fixtures if path]
        child = await asyncio.create_subprocess_exec(
            node, "--input-type=module", "-e", script + program, source, *parents,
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
            pytest.fail(f"The isolated Node {provider} test timed out", pytrace=False)
        if child.returncode != 0 or not lines:
            pytest.fail(f"The original Node {provider} contract probe failed", pytrace=False)
        return json.loads(lines.splitlines()[-1])

    return run
