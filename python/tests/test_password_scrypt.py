"""Check fixed-profile scrypt credentials and existing bcrypt accounts."""

import asyncio
import json
import os
import subprocess
from pathlib import Path
from tempfile import NamedTemporaryFile

import pytest
from molecule_api.bonds.credentials import BcryptPassword, ScryptPassword
from molecule_api.default_bonds import DefaultBonds


async def test_scrypt_accepts_only_supported_profiles_and_legacy_bcrypt():
    provider = ScryptPassword()
    first, second = await asyncio.gather(
        provider.hash("fixture password"), provider.hash("fixture password")
    )
    assert first != second and first.startswith("$scrypt$32768$8$3$")
    assert await provider.compare("fixture password", first)
    assert not await provider.compare("another test password", first)
    assert not await provider.compare(
        "fixture password", first.replace("32768", "65536")
    )
    assert not await provider.verify("fixture password", None)
    legacy = await BcryptPassword(4).hash("fixture password")
    assert await provider.compare("fixture password", legacy)
    assert not await provider.compare(
        "fixture password", legacy.replace("$04$", "$17$")
    )
    defaults = (
        DefaultBonds()
        .setup("password-scrypt")
        .setup("database-sqlite", path=":memory:")
    )
    assert isinstance(defaults.app().state.bonds.get("password"), ScryptPassword)


async def test_scrypt_round_trips_with_the_typescript_bond():
    oracle = os.getenv("MOLECULE_TEST_SCRYPT_JS_DIR")
    if not oracle:
        pytest.skip("The pinned TypeScript scrypt dependencies are unavailable")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/password/scrypt/src/provider.ts"
    )
    provider = ScryptPassword()
    sample = "fixture café 🙂"
    python_hash = await provider.hash(sample)
    with NamedTemporaryFile(dir=oracle, suffix=".ts") as ts_file:
        ts_file.write(source.read_bytes())
        ts_file.flush()
        comparison = await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--input-type=module",
                "-e",
                """
                import { readFileSync } from 'node:fs';
                import { pathToFileURL } from 'node:url';
                import { hash } from 'bcryptjs';
                const { provider } = await import(pathToFileURL(process.argv[1]).href);
                const { password, hashFromPython } = JSON.parse(readFileSync(0, 'utf8'));
                const verified = await provider.compare(password, hashFromPython);
                console.log(JSON.stringify({ verified, scrypt: await provider.hash(password), bcrypt: await hash(password, 4) }));
                """,
                ts_file.name,
            ],
            cwd=oracle,
            input=json.dumps({"password": sample, "hashFromPython": python_hash}),
            capture_output=True,
            check=True,
            timeout=20,
            text=True,
        )
    result = json.loads(comparison.stdout)
    assert result["verified"]
    assert await provider.compare(sample, result["scrypt"])
    assert await provider.compare(sample, result["bcrypt"])
