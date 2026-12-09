"""Password core and bcrypt contract coverage, including existing Node hashes."""

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import bcrypt
import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.security import Passwords, PasswordTooLong
from molecule_api.server import USER, create_app


async def test_password_bond_and_salt_rounds_contract(monkeypatch):
    first, second = Passwords(BondRegistry()), Passwords(BondRegistry())
    assert not first.has_provider()
    with pytest.raises(LookupError):
        first.get_provider()
    values = []

    class Fixture:
        async def hash(self, password, rounds):
            values.append(rounds)
            return "stored"

        async def compare(self, password, digest):
            return digest == "stored"

    provider = Fixture()
    first.set_provider(provider)
    assert first.get_provider() is provider
    assert not second.has_provider()
    for raw in (
        "",
        "stale",
        "4",
        "32",
        "11.5",
        "13",
        "0xE",
        "0o17",
        "0b1101",
        "1_3",
        "Infinity",
        "inf",
    ):
        monkeypatch.setenv("SALT_ROUNDS", raw)
        assert await first.hash("fixture") == "stored"
    await first.hash("fixture", 6)
    assert values == [12, 12, 10, 16, 11.5, 13, 14, 15, 13, 12, 16, 12, 6]
    assert await first.compare("fixture", "stored")


async def test_bcrypt_write_limits_and_existing_multibyte_passwords(monkeypatch):
    monkeypatch.setenv("SALT_ROUNDS", "4")
    provider = BcryptPassword()
    digest = await provider.hash("sample text")
    assert digest.split("$")[2] == "10"
    assert (await provider.hash("sample text", 6)).split("$")[2] == "06"
    limit = "é" * 36
    digest = await provider.hash(limit, 4)
    assert await provider.compare(limit, digest)
    assert await provider.compare(limit + "old suffix", digest)
    assert not await provider.compare(limit[:-1], digest)
    assert not await provider.verify(limit, None)
    assert not await provider.compare(limit, "invalid-format")
    for candidate in ("a" * 73, "🔒" * 19):
        with pytest.raises(PasswordTooLong, match="72 UTF-8 bytes"):
            await provider.hash(candidate, 4)
    for invalid in (3, 17, 10.5, True, "04", float("inf"), float("nan")):
        with pytest.raises(ValueError, match="integer from 4 to 16"):
            await provider.hash("fixture", invalid)
    with pytest.raises(TypeError, match="stored hash"):
        await provider.compare("fixture", None)


@pytest.mark.parametrize(
    "credential", ["sample 🔒 " + "a" * 60, "sample\udbff \ud83d\udd12"]
)
async def test_bcrypt_round_trips_with_bcryptjs(credential):
    path = os.getenv("MOLECULE_TEST_BCRYPT_JS_DIR")
    if path is None:
        pytest.skip("Set MOLECULE_TEST_BCRYPT_JS_DIR to a pinned bcryptjs installation")
    provider = BcryptPassword(4)
    digest = await provider.hash(credential)
    source = (
        "import { createRequire } from 'node:module';"
        "import { readFileSync } from 'node:fs';"
        "const require = createRequire(process.argv[1]);"
        "const bcrypt = require('bcryptjs');"
        "const { password, digest } = JSON.parse(readFileSync(0, 'utf8'));"
        "console.log(JSON.stringify([bcrypt.compareSync(password, digest), "
        "bcrypt.hashSync(password, 4).replace(/^\\$2b\\$/, '$2a$')]));"
    )
    node = await asyncio.to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", source, str(Path(path) / "oracle.mjs")],
        input=json.dumps({"password": credential, "digest": digest}),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    accepted, previous = json.loads(node.stdout)
    assert accepted
    assert await provider.compare(credential, previous)
    assert not await provider.compare("wrong fixture", previous)


async def test_original_bcrypt_provider_accepts_native_credentials_and_shared_bounds():
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/bonds/password/bcrypt/src/provider.ts"
    oracle_dir = os.getenv("MOLECULE_TEST_BCRYPT_JS_DIR")
    if node is None or oracle_dir is None or not source.is_file():
        pytest.skip("Node, the original bcrypt provider and its pinned bcryptjs dependency are required")
    oracle = Path(oracle_dir)
    manifest = json.loads(source.parents[1].joinpath("package.json").read_text())
    installed = json.loads(oracle.joinpath("node_modules/bcryptjs/package.json").read_text())
    assert installed["version"] == manifest["dependencies"]["bcryptjs"]
    provider = BcryptPassword(4)
    # All strings are disposable test inputs and are transferred over stdin only.
    sample = "🗝" * 18
    digest = await provider.hash(sample, 4)
    source_code = """
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      registerHooks({resolve(name, context, next) {
        if (name === '@molecule/api-analytics') {
          return {url: 'data:text/javascript,export function trackBondFailure(){}', shortCircuit: true};
        }
        return next(name, name === 'bcryptjs' ? {...context, parentURL: process.argv[2]} : context);
      }});
      const {provider} = await import(process.argv[1]);
      const {sample, digest} = JSON.parse(readFileSync(0, 'utf8'));
      const details = {
        accepted: await provider.compare(sample, digest),
        truncatedLegacy: await provider.compare(sample + 'old suffix', digest),
        shortFailed: !(await provider.compare(sample.slice(0, -2), digest)),
        malformedFailed: !(await provider.compare(sample, 'invalid-format')),
        lengthGuard: await provider.hash(sample + 'x', 4).then(() => false, error => error instanceof RangeError),
        costGuard: await provider.hash(sample, 4.5).then(() => false, error => error instanceof RangeError),
        missingCredential: await provider.compare(sample, null).then(() => false, error => error instanceof TypeError),
        hash: await provider.hash(sample, 4),
      };
      process.stdout.write(JSON.stringify(details));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", source_code,
        source.as_uri(), oracle.joinpath("package.json").as_uri(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env={},
    )
    result, _ = await asyncio.wait_for(child.communicate(
        json.dumps({"sample": sample, "digest": digest}).encode()
    ), 15)
    assert child.returncode == 0
    details = json.loads(result)
    original_hash = details.pop("hash")
    assert len(details) == 7 and all(details.values())
    assert bool(original_hash.startswith("$2b$04$"))
    assert await provider.compare(sample, original_hash)


async def test_bcrypt_reports_engine_failures_without_password_or_hash(monkeypatch):
    events = []

    class AnalyticsCapture:
        async def identify(self, user):
            pass

        async def track(self, event):
            events.append(event)

        async def page(self, page):
            pass

    def fail(*args):
        raise RuntimeError("bcrypt engine failed with sensitive input")

    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    provider = BcryptPassword(4)
    bonds.bond("password", provider)
    bonds.bond("analytics", AnalyticsCapture())
    create_app(bonds)
    assert await provider.compare("fixture", "invalid-format") is False
    monkeypatch.setattr(bcrypt, "hashpw", fail)
    monkeypatch.setattr(bcrypt, "checkpw", fail)
    with pytest.raises(RuntimeError):
        await provider.hash("fixture")
    with pytest.raises(RuntimeError):
        await provider.compare("fixture", "stored")
    await asyncio.sleep(0)
    assert events == [
        {
            "name": "bond.failure",
            "properties": {
                "bond": "password-bcrypt",
                "operation": operation,
                "errorName": "RuntimeError",
                "message": message,
            },
        }
        for operation, message in (
            ("hash", "bcrypt hashing failed."),
            ("compare", "bcrypt verification failed."),
        )
    ]


def test_signup_rejects_overlength_bcrypt_without_creating_an_account():
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("password", BcryptPassword(4))
    key = uuid4().hex
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    with TestClient(create_app(bonds, [USER])) as client:
        account = {
            "username": "byte-limit",
            "email": "limit@example.test",
            "password": "🔒" * 19,
        }
        refused = client.post("/api/users", json=account)
        assert refused.status_code == 400
        assert refused.json()["errorKey"] == "user.error.passwordTooLong"
        assert (
            client.post(
                "/api/users", json={**account, "password": "🔒" * 18}
            ).status_code
            == 201
        )
