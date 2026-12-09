"""Cross-runtime JWT claims, key families and signature checks."""

import json
import os
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from jwt.exceptions import InvalidSubjectError
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import JwtSessionTokens
from molecule_api.bonds.jsonwebtoken import JsonWebTokens
from molecule_api.jwt import (
    Jwt,
    JwtDecodeOptions,
    JwtSettings,
    JwtSignOptions,
    JwtVerifyOptions,
    generate_key_pair,
    resolve_key_settings,
    write_keys,
)
from molecule_api.project import session_tokens_from_environment


@pytest.fixture
def jwt_keys():
    return generate_key_pair()


def test_jwt_app_settings_and_claims(jwt_keys, monkeypatch):
    monkeypatch.setenv("JWT_ALGORITHM", "invalid")
    monkeypatch.setenv("JWT_EXPIRES_TIME", "0")
    monkeypatch.setenv("JWT_REFRESH_TIME", "90")
    settings = JwtSettings.from_environment()
    assert settings.algorithm == "RS256" and settings.expires_in == 604_800
    assert settings.refresh_in == 90
    app = Jwt(
        BondRegistry(),
        JwtSettings(
            algorithm="RS256",
            expires_in=48,
            public_key=jwt_keys.public_key,
            private_key=jwt_keys.private_key,
        ),
    )
    assert not app.has_provider()
    with pytest.raises(LookupError):
        app.get_provider()
    app.set_provider(JsonWebTokens())
    assert not Jwt(BondRegistry()).has_provider()
    token = app.sign(
        {"topic": "fixture"},
        JwtSignOptions(
            audience=("dashboard", "mobile"),
            issuer="example.test",
            subject="demo",
            jwtid="session-fixture",
            keyid="test-key",
            header={"kid": "explicit"},
        ),
    )
    claims = app.verify(
        token,
        JwtVerifyOptions(
            audience="mobile", issuer=("test", "example.test"), subject="demo"
        ),
    )
    assert claims["topic"] == "fixture" and claims["exp"] - claims["iat"] == 48
    assert claims["jti"] == "session-fixture"
    inspected = app.decode(token, JwtDecodeOptions(complete=True))
    assert inspected["header"]["kid"] == "explicit"
    assert inspected["payload"] == claims
    assert isinstance(inspected["signature"], str)
    assert app.verify(token, JwtVerifyOptions(complete=True)) == inspected
    assert app.decode("not a JWT") is None
    with pytest.raises(jwt.InvalidAudienceError):
        app.verify(token, JwtVerifyOptions(audience="other"))
    with pytest.raises(jwt.InvalidIssuerError):
        app.verify(token, JwtVerifyOptions(issuer="other"))
    with pytest.raises(InvalidSubjectError):
        app.verify(token, JwtVerifyOptions(subject="other"))
    with pytest.raises(ValueError, match="signing header"):
        app.sign({}, JwtSignOptions(header={"alg": "HS256"}))
    assert jwt_keys.private_key not in repr(jwt_keys)
    assert jwt_keys.private_key not in repr(app.settings)


def test_jwt_expiry_not_before_and_max_age_are_enforced():
    key = uuid4().hex + uuid4().hex
    adapter = JsonWebTokens()
    expired = adapter.sign_jwt({}, JwtSignOptions("HS256", expires_in="-2s"), key)
    with pytest.raises(jwt.ExpiredSignatureError):
        adapter.verify_jwt(expired, JwtVerifyOptions(ignore_expiration=True), key)
    assert adapter.verify_jwt(expired, JwtVerifyOptions(clock_tolerance=10), key)
    future = adapter.sign_jwt({}, JwtSignOptions("HS256", not_before="1h"), key)
    with pytest.raises(jwt.ImmatureSignatureError):
        adapter.verify_jwt(future, JwtVerifyOptions(ignore_not_before=True), key)
    aged = adapter.sign_jwt(
        {"iat": int(time.time()) - 10}, JwtSignOptions("HS256", expires_in="1m"), key
    )
    with pytest.raises(jwt.ExpiredSignatureError, match="maxAge"):
        adapter.verify_jwt(aged, JwtVerifyOptions(max_age=0), key)
    assert adapter.verify_jwt(aged, JwtVerifyOptions(max_age="20s"), key)
    with pytest.raises(ValueError, match="nonempty sequence"):
        adapter.verify_jwt(aged, JwtVerifyOptions(algorithms=[]), key)
    with pytest.raises(ValueError, match="clock tolerance"):
        adapter.verify_jwt(aged, JwtVerifyOptions(clock_tolerance=-1), key)
    with pytest.raises(TypeError, match="nonempty"):
        adapter.verify_jwt(aged, JwtVerifyOptions(issuer=("",)), key)
    with pytest.raises(jwt.InvalidAlgorithmError):
        adapter.verify_jwt(aged, JwtVerifyOptions(algorithms=("RS256",)), key)


def test_jwt_rsa_pss_and_ec_key_types_preserve_existing_session_contract(jwt_keys):
    adapter = JsonWebTokens()
    pss = JwtSessionTokens(jwt_keys.private_key, jwt_keys.public_key, "PS256")
    signed = pss.sign({"userId": "test", "deviceId": "device"}, 20)
    assert pss.verify(signed)["deviceId"] == "device"
    assert pss.verify("not a JWT") is None
    wrong_curve = ec.generate_private_key(ec.SECP384R1())
    private_ec = wrong_curve.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    public_ec = wrong_curve.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    token = adapter.sign_jwt(
        {"topic": "fixture"}, JwtSignOptions("ES384", expires_in=20), private_ec
    )
    assert (
        adapter.verify_jwt(token, JwtVerifyOptions(algorithms=("ES384",)), public_ec)[
            "topic"
        ]
        == "fixture"
    )
    with pytest.raises(ValueError, match="curve"):
        adapter.sign_jwt({}, JwtSignOptions("ES256"), private_ec)


def test_jwt_node_signing_and_verification_are_interoperable(jwt_keys):
    base = os.getenv("MOLECULE_TEST_JSONWEBTOKEN_DIR")
    if base is None:
        pytest.skip(
            "Set MOLECULE_TEST_JSONWEBTOKEN_DIR to a pinned jsonwebtoken installation"
        )
    worker = JsonWebTokens()
    token = worker.sign_jwt(
        {"topic": "python"},
        JwtSignOptions("RS256", expires_in="1m", issuer="test", audience="frontend"),
        jwt_keys.private_key,
    )
    script = (
        "import { createRequire } from 'node:module';"
        "import { readFileSync } from 'node:fs';"
        "const jwt=createRequire(process.argv[1])('jsonwebtoken');"
        "const fixture=JSON.parse(readFileSync(0,'utf8'));"
        "const parsed=jwt.verify(fixture.token,fixture.publicKey,"
        "{algorithms:['RS256'],issuer:'test',audience:'frontend'});"
        "const issued=jwt.sign({topic:'node'},fixture.privateKey,"
        "{algorithm:'PS256',expiresIn:'1m',issuer:'test',audience:'frontend'});"
        "console.log(JSON.stringify({topic:parsed.topic,issued}));"
    )
    process = subprocess.run(
        ["node", "--input-type=module", "-e", script, str(Path(base) / "oracle.mjs")],
        input=json.dumps(
            {
                "token": token,
                "privateKey": jwt_keys.private_key,
                "publicKey": jwt_keys.public_key,
            }
        ),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    response = json.loads(process.stdout)
    assert response["topic"] == "python"
    claims = worker.verify_jwt(
        response["issued"],
        JwtVerifyOptions(algorithms=("PS256",), issuer="test", audience="frontend"),
        jwt_keys.public_key,
    )
    assert claims["topic"] == "node"


def test_key_bootstrap_is_persistent_and_concurrent(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("JWT_PRIVATE_KEY", raising=False)
    monkeypatch.delenv("JWT_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("JWT_KEYS_DIR", raising=False)
    monkeypatch.setenv("NODE_ENV", "development")
    monkeypatch.setenv("JWT_ALGORITHM", "RS256")
    settings = JwtSettings.from_environment()
    with ThreadPoolExecutor(max_workers=4) as workers:
        configurations = list(workers.map(resolve_key_settings, [settings] * 4))
    original = configurations[0]
    assert all(item.public_key == original.public_key for item in configurations)
    base = tmp_path / ".keys" / "development"
    assert (base / "jwt_private_key.pem").stat().st_mode & 0o777 == 0o600
    assert (base / "jwt_public_key.pem").read_text() == original.public_key

    sessions = session_tokens_from_environment()
    token = sessions.sign({"userId": "fixture", "deviceId": "fixture-device"}, 30)
    (base / "jwt_public_key.pem").unlink()
    restored = session_tokens_from_environment()
    assert restored.verify(token)["deviceId"] == "fixture-device"
    assert (base / "jwt_public_key.pem").read_text() == original.public_key


def test_key_configuration_normalizes_pem_and_supports_legacy_migration(
    tmp_path, monkeypatch, jwt_keys
):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("NODE_ENV", "production")
    monkeypatch.setenv("JWT_KEYS_DIR", str(tmp_path / "persisted"))
    monkeypatch.delenv("JWT_PRIVATE_KEY", raising=False)
    monkeypatch.delenv("JWT_PUBLIC_KEY", raising=False)
    monkeypatch.setenv("JWT_ALGORITHM", "RS256")
    with pytest.raises(RuntimeError, match="required in production"):
        resolve_key_settings(JwtSettings.from_environment())
    assert not (tmp_path / "persisted").exists()

    legacy = tmp_path / "node_modules" / "@molecule" / ".keys" / "production"
    write_keys(legacy)
    migrated = resolve_key_settings(JwtSettings.from_environment())
    assert migrated.public_key == (legacy / "jwt_public_key.pem").read_text()
    assert (tmp_path / "persisted" / "production" / "jwt_private_key.pem").is_file()

    monkeypatch.setenv("JWT_PRIVATE_KEY", jwt_keys.private_key.replace("\n", "\\n"))
    config = resolve_key_settings(JwtSettings.from_environment())
    assert config.public_key == jwt_keys.public_key
