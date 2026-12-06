"""Check OAuth provider-specific wire formats through loopback receivers."""

import asyncio
import json
from base64 import b64encode
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.gitlab_oauth import GitLabOAuth
from molecule_api.bonds.google_oauth import GoogleOAuth
from molecule_api.bonds.microsoft_oauth import MicrosoftOAuth
from molecule_api.bonds.twitter_oauth import TwitterOAuth
from molecule_api.oauth import OAuthAuthorizeParams, OAuthTransportError


@pytest.mark.parametrize(
    "provider_type,scope",
    [
        (GoogleOAuth, "openid email profile"),
        (GitLabOAuth, "read_user"),
        (MicrosoftOAuth, "openid email profile User.Read"),
        (TwitterOAuth, "users.read tweet.read"),
    ],
)
async def test_profile_oauth_authorization_exchange_and_email_verification(
    provider_type, scope, monkeypatch, caplog
):
    token, secret = uuid4().hex, uuid4().hex
    name = provider_type.server_name
    redirect = "https://app.example.test/login"
    verifier = uuid4().hex
    expected_basic = "Basic " + b64encode(f"portable-client:{secret}".encode()).decode()
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    caplog.set_level("DEBUG", logger="httpcore")
    requested_fields, exchanged = [], []
    profile = {
        "id": "42",
        "sub": "42",
        "username": "portable",
        "email": "member@example.test",
        "given_name": "Portable",
        "family_name": "Member",
        "email_verified": True,
        "confirmed_at": "2026-12-06T22:00:00Z",
        "userPrincipalName": "member@example.test",
        "givenName": "Portable",
        "surname": "Member",
        "description": "Portable profile",
        "profile_image_url": "https://images.example.test/photo_normal.png",
    }

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, uri, _ = head[0].split(" ", 2)
            path = urlsplit(uri)
            pairs = (line.split(": ", 1) for line in head[1:] if line)
            headers = {key.lower(): value for key, value in pairs}
            status, body = 200, {}
            if method == "POST" and path.path == "/token":
                form = parse_qs(
                    (await reader.readexactly(int(headers["content-length"]))).decode()
                )
                if name == "twitter":
                    auth = (
                        headers.get("authorization") == expected_basic
                        and "client_secret" not in form
                    )
                else:
                    auth = (
                        form.get("client_secret") == [secret]
                        and "authorization" not in headers
                    )
                wire = (
                    form.get("client_id") == ["portable-client"]
                    and form.get("grant_type") == ["authorization_code"]
                    and form.get("redirect_uri") == [redirect]
                    and form.get("code_verifier") == [verifier]
                    and headers.get("content-type")
                    == "application/x-www-form-urlencoded"
                )
                exchanged.append(auth and wire)
                code = form.get("code", [None])[0]
                if code == "declined":
                    status = 400
                    body = (
                        {"error": "invalid_grant"}
                        if name != "twitter"
                        else {
                            "error": "invalid_request",
                            "error_description": "The authorization code expired.",
                        }
                    )
                elif code == "unavailable":
                    status, body = 503, {"error_description": secret}
                elif code == "tokenless":
                    body = {"error": "invalid_grant"}
                else:
                    body = {"access_token": token}
            elif (
                method == "GET"
                and path.path == "/profile"
                and headers.get("authorization") == f"Bearer {token}"
            ):
                requested_fields.append(parse_qs(path.query))
                body = {"data": profile} if name == "twitter" else profile
            else:
                status = 401
            encoded = json.dumps(body).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(encoded)}\r\nX-Private-Diagnostic: {secret}\r\nConnection: close\r\n\r\n".encode()
                + encoded
            )
            await writer.drain()
        except asyncio.IncompleteReadError:
            return
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with server:
        base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        provider = provider_type(
            client_id="portable-client",
            client_secret=secret,
            authorize_endpoint=base + "/authorize?source=parity",
            token_endpoint=base + "/token",
            user_endpoint=base + "/profile",
        )
        try:
            url = provider.get_authorize_url(
                OAuthAuthorizeParams("state-value", redirect, "challenge")
            )
            query = parse_qs(urlsplit(url).query)
            expected_query = {
                "source": ["parity"],
                "client_id": ["portable-client"],
                "redirect_uri": [redirect],
                "state": ["state-value"],
                "scope": [scope],
                "response_type": ["code"],
                "code_challenge": ["challenge"],
                "code_challenge_method": ["S256"],
            }
            if name == "microsoft":
                expected_query["response_mode"] = ["query"]
            assert query == expected_query
            verified = await provider.verify("accepted", verifier, redirect)
            assert verified["oauthId"] == "42" and verified["oauthServer"] == name
            assert verified["emailVerified"] is (name in {"google", "gitlab"})
            if name in {"google", "microsoft"}:
                assert verified["name"] == "Portable Member"
            if name == "twitter":
                assert (
                    verified["avatar"]
                    == "https://images.example.test/photo_400x400.png"
                )
                assert verified["bio"] == "Portable profile"
                assert requested_fields[0] == {
                    "user.fields": ["description,profile_image_url"]
                }
            profile.update(email_verified="true", confirmed_at="invalid")
            unverified = await provider.verify("accepted", verifier, redirect)
            assert not unverified["emailVerified"]
            assert await provider.verify("declined", verifier, redirect) is None
            if name == "microsoft":
                with pytest.raises(
                    OAuthTransportError, match="omitted the access token"
                ):
                    await provider.verify("tokenless", verifier, redirect)
            else:
                assert await provider.verify("tokenless", verifier, redirect) is None
            with pytest.raises(OAuthTransportError, match="HTTP 503"):
                await provider.verify("unavailable", verifier, redirect)
        finally:
            await provider.close()
    assert exchanged == [True] * 5 and len(requested_fields) == 2
    leaked = secret in caplog.text or token in caplog.text
    assert not leaked
