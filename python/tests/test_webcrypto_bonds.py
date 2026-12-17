"""Compare Python field encryption and sessions with the Web Crypto source bonds."""

import asyncio
import json
import os
import secrets
import subprocess
from pathlib import Path
from tempfile import NamedTemporaryFile

import jwt
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.webcrypto_encryption import WebCryptoAes
from molecule_api.bonds.webcrypto_jwt import WebCryptoJwt
from molecule_api.jwt import Jwt

ROOT = Path(__file__).resolve().parents[2]


async def test_webcrypto_aes_round_trips_across_versions_and_source_runtime():
    old_key, active_key, next_key = (secrets.token_hex(32) for _ in range(3))
    context = "record/fixture"
    first = WebCryptoAes(old_key, key_version=2)
    current = WebCryptoAes(
        active_key, key_version=4, prior_keys=[{"version": 2, "key": old_key}]
    )
    old_ciphertext = await first.encrypt("Original payload 📎", context)
    current_ciphertext = await current.encrypt("Current payload", context)
    await current.rotate_key(active_key, next_key)
    assert (await current.encrypt("After rotation", context)).startswith("v5:")
    comparison = await asyncio.to_thread(
        subprocess.run,
        [
            "node",
            "--input-type=module",
            "-e",
            """
            import {readFileSync} from 'node:fs';
            import {createProvider} from './packages/api/bonds/encryption/webcrypto/src/provider.ts';
            const input = JSON.parse(readFileSync(0, 'utf8'));
            const p = createProvider({key: input.active, keyVersion: 4, priorKeys: [{version: 2, key: input.old}]});
            const old = await p.decrypt(input.oldCiphertext, input.context);
            const current = await p.decrypt(input.ciphertext, input.context);
            await p.rotateKey(input.active, input.next);
            const fromJs = await p.encrypt('Browser string 💧', input.context);
            console.log(JSON.stringify({old, current, fromJs, digest: await p.hash('fixture café')}));
            """,
        ],
        cwd=ROOT,
        input=json.dumps(
            {
                "old": old_key,
                "active": active_key,
                "next": next_key,
                "oldCiphertext": old_ciphertext,
                "ciphertext": current_ciphertext,
                "context": context,
            }
        ),
        check=True,
        capture_output=True,
        timeout=20,
        text=True,
    )
    result = json.loads(comparison.stdout)
    assert (result["old"], result["current"]) == (
        "Original payload 📎",
        "Current payload",
    )
    assert await current.decrypt(result["fromJs"], context) == "Browser string 💧"
    assert await current.decrypt(await current.encrypt("\ufeffFixture")) == "\ufeffFixture"
    assert await current.verify("fixture café", result["digest"])
    assert not await current.verify("fixture café", result["digest"].upper())
    with pytest.raises(ValueError, match="authentication"):
        await current.decrypt(result["fromJs"], "another record")
    with pytest.raises(ValueError, match="Duplicate"):
        WebCryptoAes(active_key, prior_keys=[{"version": 2, "key": old_key}] * 2)


async def test_webcrypto_jwt_validates_type_algorithm_and_expiry():
    secret = secrets.token_hex(32)
    bonds = BondRegistry()
    provider = WebCryptoJwt(secret, expires_in_seconds=123)
    facade = Jwt(bonds)
    facade.set_async_provider(provider)
    with pytest.raises(TypeError, match="asynchronous signing"):
        facade.sign({"userId": "fixture"})
    credential = await facade.sign_async({"userId": "fixture"})
    claims = await facade.verify_async(credential)
    assert claims["userId"] == "fixture" and claims["exp"] - claims["iat"] == 123
    assert await facade.decode_async("malformed") is None
    wrong_algorithm = jwt.encode(dict(claims), secret, algorithm="HS384")
    wrong_header = jwt.encode(
        dict(claims), secret, algorithm="HS256", headers={"typ": "different"}
    )
    expired = jwt.encode(
        {**claims, "exp": claims["iat"] - 1}, secret, algorithm="HS256"
    )
    for invalid in (wrong_algorithm, wrong_header, expired):
        with pytest.raises(jwt.InvalidTokenError):
            await facade.verify_async(invalid)
        assert provider.verify(invalid) is None
    with pytest.raises(ValueError, match="32 bytes"):
        WebCryptoJwt("fixture too short")


async def test_webcrypto_jwt_round_trips_with_the_typescript_bond():
    oracle = os.getenv("MOLECULE_TEST_SCRYPT_JS_DIR")
    if not oracle:
        pytest.skip("The pinned TypeScript Web Crypto JWT dependencies are unavailable")
    source = ROOT / "packages/api/bonds/jwt/webcrypto/src/provider.ts"
    secret = secrets.token_hex(32)
    provider = WebCryptoJwt(secret)
    python_token = await provider.sign_async({"userId": "fixture"})
    with NamedTemporaryFile(dir=oracle, suffix=".ts") as ts_file:
        ts_file.write(source.read_bytes())
        ts_file.flush()
        result = await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--input-type=module",
                "-e",
                """
                import {readFileSync} from 'node:fs';
                import {pathToFileURL} from 'node:url';
                const {createProvider} = await import(pathToFileURL(process.argv[1]).href);
                const {secret, pythonToken} = JSON.parse(readFileSync(0, 'utf8'));
                const provider = createProvider({secret});
                const verified = (await provider.verifyAsync(pythonToken)).userId;
                const jsToken = await provider.signAsync({userId: 'source fixture'});
                console.log(JSON.stringify({verified, jsToken}));
                """,
                ts_file.name,
            ],
            cwd=oracle,
            input=json.dumps({"secret": secret, "pythonToken": python_token}),
            check=True,
            capture_output=True,
            timeout=20,
            text=True,
        )
    comparison = json.loads(result.stdout)
    assert comparison["verified"] == "fixture"
    assert (await provider.verify_async(comparison["jsToken"]))[
        "userId"
    ] == "source fixture"
