"""Verify authenticator enrollment and challenge replay protection."""

import asyncio
import base64
import json
import os
import secrets
import subprocess
from pathlib import Path

import pyotp
import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.totp import Totp
from molecule_api.server import USER, create_app
from molecule_api.two_factor import TwoFactor


def test_enrollment_login_replay_and_disable(resource_database):
    now = [1_767_225_600]
    signing_key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(signing_key, signing_key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("two-factor", Totp(clock=lambda: now[0]))
    with TestClient(create_app(bonds, [USER])) as client:
        account = {"email": "auth@example.test", "password": "valid-password"}
        assert client.post("/api/users", json=account).status_code == 201
        endpoint = "/api/users/me/verify-two-factor"
        enrolled = client.post(endpoint, json={"action": "setup"})
        assert enrolled.status_code == 200
        setup = enrolled.json()
        if not setup["keyUrl"].startswith("otpauth://totp/") or not setup[
            "QRImageUrl"
        ].startswith("data:image/png;base64,"):
            pytest.fail("Expected a local TOTP provisioning URI and QR image")
        authenticator = pyotp.TOTP(setup["secret"])
        initial = authenticator.generate_otp(now[0] // 30)
        assert client.post(
            endpoint, json={"action": "enable", "token": initial}
        ).json() == {"twoFactorEnabled": True}
        client.post("/api/users/logout")
        challenge = client.post("/api/users/log-in", json=account)
        assert challenge.status_code == 206 and challenge.json() == {
            "twoFactorRequired": True
        }
        repeated = client.post(
            "/api/users/log-in", json={**account, "twoFactorToken": initial}
        )
        assert (
            repeated.status_code == 403
            and repeated.json()["errorKey"] == "user.error.invalidTwoFactorToken"
        )
        now[0] += 30
        challenge_code = authenticator.generate_otp(now[0] // 30)
        assert (
            client.post(
                "/api/users/log-in", json={**account, "twoFactorToken": challenge_code}
            ).status_code
            == 200
        )
        assert (
            client.post(
                endpoint, json={"action": "disable", "token": challenge_code}
            ).status_code
            == 403
        )
        now[0] += 30
        disable_code = authenticator.generate_otp(now[0] // 30)
        assert client.post(
            endpoint, json={"action": "disable", "token": disable_code}
        ).json() == {"twoFactorEnabled": False}


async def test_two_factor_matches_window_format_and_malformed_secret():
    now = 1_767_225_600
    provider = Totp(clock=lambda: now)
    secret = provider.generate_secret()
    otp = pyotp.TOTP(secret)
    token = otp.generate_otp(now // 30 - 2)
    grouped = token[:3] + " " + token[3:]
    verification = await provider.verify(secret, grouped)
    assert verification.valid and verification.time_step == now // 30 - 2
    assert (
        await provider.verify(secret, token, after_time_step=now // 30)
    ).reason == "replay"
    assert (await provider.verify(secret, "aaaaaa")).reason == "format"
    assert (await provider.verify(secret, token, epoch_tolerance=(0, 0))).valid is False
    with pytest.raises(ValueError, match="Stored two-factor secret is invalid"):
        await provider.verify("invalid-!", token)


async def test_two_factor_provider_registration_and_delegation():
    now = 1_767_225_600
    first, second = TwoFactor(BondRegistry()), TwoFactor(BondRegistry())
    assert not first.has_provider()
    with pytest.raises(LookupError):
        first.generate_secret()
    provider = Totp(clock=lambda: now)
    first.set_provider(provider)
    secret = first.generate_secret()
    assert first.get_provider() is provider and not second.has_provider()
    urls = await first.get_urls("a+b@example.test", "Molecule Labs", secret)
    if not urls["keyUrl"].startswith(
        "otpauth://totp/Molecule%20Labs:a%2Bb%40example.test?"
    ):
        pytest.fail("The enrollment URI has an incorrect label")
    prefix, _, data = urls["QRImageUrl"].partition(",")
    assert prefix == "data:image/png;base64"
    if not base64.b64decode(data).startswith(b"\x89PNG\r\n\x1a\n"):
        pytest.fail("The enrollment URL does not contain a PNG image")
    otp = pyotp.TOTP(secret)
    token = otp.generate_otp(now // 30)
    assert (
        await first.verify(secret, token, after_time_step=-1)
    ).time_step == now // 30
    assert (
        await first.verify(secret, token, after_time_step=now // 30 + 2)
    ).reason == "replay"
    with pytest.raises(ValueError, match="re-run setup"):
        await first.verify("MZXW6===", token)


async def test_two_factor_matches_pinned_otplib_uri_and_real_codes():
    path = os.getenv("MOLECULE_TEST_OTPLIB_JS_DIR")
    if path is None:
        pytest.skip(
            "Set MOLECULE_TEST_OTPLIB_JS_DIR to an installation of otplib 13.5.0"
        )
    node_source = """
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const require = createRequire(process.argv[1]);
const entry = require.resolve('otplib');
const metadata = JSON.parse(readFileSync(join(dirname(entry), '..', 'package.json'), 'utf8'));
if (metadata.version !== '13.5.0') throw new Error('Unexpected otplib release');
const {generateURI, generateSync, verifySync} = require('otplib');
const {epoch, secret, accounts} = JSON.parse(readFileSync(0, 'utf8'));
const records = [-2, -1, 0, 1, 2].map(offset => {
  const token = generateSync({epoch: epoch + offset * 30, secret});
  const result = verifySync({epoch, secret, token, epochTolerance: [60, 30]});
  return {token, valid: result.valid, step: result.timeStep ?? null};
});
let invalid = 100000;
while (verifySync({epoch, secret, token: String(invalid), epochTolerance: [60, 30]}).valid) invalid++;
const uris = accounts.map(([issuer, label]) => generateURI({issuer, label, secret}));
console.log(JSON.stringify({records, invalid: String(invalid), uris}));
"""
    # RFC 6238 public test vector, unrelated to any account.
    secret = base64.b32encode(b"12345678901234567890").decode()
    now = 1_767_225_600
    accounts = [("Molecule Labs/é", "a+b@example.test"), ("a:b", "a:b"), ("", "label")]
    node = await asyncio.to_thread(
        subprocess.run,
        [
            "node",
            "--input-type=module",
            "-e",
            node_source,
            str(Path(path) / "oracle.mjs"),
        ],
        input=json.dumps({"secret": secret, "epoch": now, "accounts": accounts}),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    actual = json.loads(node.stdout)
    provider = Totp(clock=lambda: now)
    for record in actual["records"]:
        result = await provider.verify(secret.lower(), "\ufeff" + record["token"])
        assert (result.valid, result.time_step) == (record["valid"], record["step"])
        if record["valid"]:
            replayed = await provider.verify(
                secret, record["token"], after_time_step=now // 30 + 5
            )
            assert not replayed.valid and replayed.reason == "replay"
    rejected = await provider.verify(
        secret, actual["invalid"], after_time_step=now // 30 + 5
    )
    assert not rejected.valid and rejected.reason is None
    for (issuer, label), expected in zip(accounts, actual["uris"], strict=True):
        if (await provider.get_urls(label, issuer, secret))["keyUrl"] != expected:
            pytest.fail("The Python provisioning URI differs from otplib")
