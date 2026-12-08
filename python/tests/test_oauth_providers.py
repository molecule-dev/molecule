"""Check OAuth provider-specific wire formats through loopback receivers."""

import asyncio
import json
import os
import shutil
from base64 import b64encode
from pathlib import Path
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
    token, other_token, redirect_token, secret = (uuid4().hex for _ in range(4))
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
            status, body, location = 200, {}, ""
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
                    body = {
                        "access_token": {"unverified": other_token, "redirect": redirect_token}.get(code, token)
                    }
            elif method == "GET" and path.path == "/profile" and headers.get("authorization") == f"Bearer {redirect_token}":
                status = 307
                location = "Location: /profile-must-not-be-followed\r\n"
            elif (
                method == "GET"
                and path.path == "/profile"
                and headers.get("authorization") in {f"Bearer {token}", f"Bearer {other_token}"}
            ):
                requested_fields.append(parse_qs(path.query))
                fields = profile.copy()
                if headers["authorization"] == f"Bearer {other_token}":
                    fields.update(email_verified="true", confirmed_at="invalid")
                body = {"data": fields} if name == "twitter" else fields
            elif path.path == "/profile-must-not-be-followed":
                requested_fields.append({"unexpected_redirect": ["true"]})
                status = 401
            else:
                status = 401
            encoded = json.dumps(body).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(encoded)}\r\nX-Private-Diagnostic: {secret}\r\n{location}Connection: close\r\n\r\n".encode()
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
            unverified = await provider.verify("unverified", verifier, redirect)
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
            with pytest.raises(OAuthTransportError, match="HTTP 307"):
                await provider.verify("redirect", verifier, redirect)
            assert exchanged == [True] * 6 and len(requested_fields) == 2
            node = shutil.which("node")
            fixture = os.getenv("MOLECULE_TEST_PROFILE_OAUTH_JS_DIR")
            if node is not None and fixture and Path(fixture, name, "dist/index.js").is_file():
                await _verify_original_profile(
                    node, Path(fixture, name), name, base, redirect, verifier,
                    (token, other_token, redirect_token, secret), expected_query,
                    [
                        verified, unverified, None,
                        "transport failure" if name == "microsoft" else None,
                        "transport failure", "transport failure",
                    ],
                )
                assert exchanged == [True] * 12
                assert requested_fields[2:] == requested_fields[:2]
        finally:
            await provider.close()
    leaked = any(value in caplog.text for value in (secret, token, other_token, redirect_token))
    assert not leaked


async def _verify_original_profile(
    node, fixture, name, base, redirect, verifier, sensitive, expected_query, expected,
):
    script = """
        import { readFileSync } from 'node:fs';
        import { getAuthorizeUrl, verify } from './dist/index.js';
        const { name, base, redirect, verifier } = JSON.parse(readFileSync(0, 'utf8'));
        if (name === 'microsoft') {
          // Keep the provider's destination selection intact and deliver the same wire request locally.
          const originalFetch = globalThis.fetch;
          const endpoints = new Map([
            ['https://login.microsoftonline.com/common/oauth2/v2.0/token', '/token'],
            ['https://graph.microsoft.com/v1.0/me', '/profile'],
          ]);
          globalThis.fetch = (url, options) => {
            const path = endpoints.get(String(url));
            if (!path) throw Error('The original provider selected an unexpected URL');
            return originalFetch(base + path, options);
          };
        }
        const authorization = getAuthorizeUrl({
          state: 'state-value', redirectUri: redirect, codeChallenge: 'challenge',
        });
        const results = [];
        for (const code of ['accepted', 'unverified', 'declined', 'tokenless', 'unavailable', 'redirect']) {
          try { results.push(await verify(code, verifier, redirect)); }
          catch (error) {
            if (code !== 'unavailable' && code !== 'redirect' &&
                !(name === 'microsoft' && code === 'tokenless')) {
              throw Error('The original OAuth exchange failed');
            }
            results.push('transport failure');
          }
        }
        process.stdout.write(JSON.stringify({authorization, results}) + '\\n');
    """
    prefix = f"OAUTH_{name.upper()}"
    env = {
        "PATH": os.environ.get("PATH", os.defpath),
        f"{prefix}_CLIENT_ID": "portable-client",
        f"{prefix}_CLIENT_SECRET": sensitive[-1],
        f"{prefix}_AUTHORIZE_URL": base + "/authorize?source=parity",
        f"{prefix}_TOKEN_URL": base + "/token",
        f"{prefix}_USER_URL": base + "/profile",
    }
    process = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, cwd=fixture, env=env,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"name": name, "base": base, "redirect": redirect, "verifier": verifier}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 20)
    assert process.returncode == 0, "The original OAuth fixture did not complete"
    assert not any(value.encode() in output + diagnostics for value in (*sensitive, verifier))
    result = json.loads(output.splitlines()[-1])
    authorization = urlsplit(result["authorization"])
    if name == "microsoft":
        assert authorization.scheme == "https"
        assert authorization.netloc == "login.microsoftonline.com"
        assert authorization.path == "/common/oauth2/v2.0/authorize"
        expected_query = {key: value for key, value in expected_query.items() if key != "source"}
    assert parse_qs(authorization.query) == expected_query
    assert result["results"] == expected
