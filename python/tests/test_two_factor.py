"""Verify authenticator enrollment and challenge replay protection."""

import secrets

import pyotp
import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.totp import Totp
from molecule_api.server import USER, create_app


def test_enrollment_login_replay_and_disable():
    now = [1_767_225_600]
    signing_key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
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
        ].startswith("data:image/svg+xml;base64,"):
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
