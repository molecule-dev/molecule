"""Verify private, single-use account recovery through a bonded email transport."""

import re
import secrets
from datetime import UTC, datetime, timedelta
from functools import partial

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.emails import Emails
from molecule_api.server import USER, create_app


def test_reset_is_single_use_and_revokes_existing_sessions():
    signing_key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("jwt", JwtSessionTokens(signing_key, signing_key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    emails = Emails(bonds)
    capture = EmailCapture()
    emails.set_transport(capture)
    assert emails.has_transport() and emails.get_transport() is capture
    app = create_app(bonds, [USER], site_origin="https://app.example.test")
    with TestClient(app) as client:
        credentials = {"email": "reset@example.test", "password": "valid-password"}
        created = client.post("/api/users", json=credentials)
        assert created.status_code == 201
        user = created.json()["user"]
        previous = {"authorization": created.headers["authorization"]}
        forgot = "/api/users/forgot-password"
        reset = "/api/users/reset-password"
        assert client.post(forgot, json={"email": "unknown@example.test"}).json() == {
            "success": True
        }
        assert not capture.messages
        assert client.post(forgot, json={"email": " RESET@example.test "}).json() == {
            "success": True
        }
        assert len(capture.messages) == 1
        message = capture.messages[0]
        assert message.sender == "no-reply@app.example.test"
        match = re.search(r"token=([0-9a-f]{64})", message.text or "")
        assert match is not None, "Missing recovery credential"
        token = match[1]
        assert client.portal is not None
        private = client.portal.call(
            partial(app.state.store.find_one, "usersSecrets", id=user["id"])
        )
        assert private is not None
        if private["passwordResetToken"] == token:
            raise AssertionError("Recovery token was stored without hashing")
        client.portal.call(
            partial(
                app.state.store.update,
                "usersSecrets",
                {
                    "passwordResetTokenAt": datetime.now(UTC) - timedelta(hours=2),
                },
                id=user["id"],
            )
        )
        assert (
            client.post(
                reset, json={"token": token, "password": "new-password"}
            ).status_code
            == 401
        )
        assert client.post(forgot, json={"email": user["email"]}).status_code == 200
        match = re.search(r"token=([0-9a-f]{64})", capture.messages[-1].text or "")
        assert match is not None, "Missing replacement recovery credential"
        replacement = {"token": match[1], "password": "new-password"}
        assert client.post(reset, json=replacement).json() == {"success": True}
        assert client.post(reset, json=replacement).status_code == 401
        assert client.get("/api/users/me", headers=previous).status_code == 401
        assert client.post("/api/users/log-in", json=credentials).status_code == 403
        assert (
            client.post(
                "/api/users/log-in", json={**credentials, "password": "new-password"}
            ).status_code
            == 200
        )
