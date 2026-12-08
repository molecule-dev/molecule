"""Verify OAuth browser initiation and account linking against a protocol receiver."""

import asyncio
import json
import os
import shutil
from base64 import urlsafe_b64encode
from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest

from molecule_api.analytics import Analytics
from molecule_api.bonds.github_oauth import GitHubOAuth
from molecule_api.oauth import OAuth, OAuthAuthorizeParams
from molecule_api.project import from_environment
from molecule_api.secrets import Secrets
from molecule_api.server import API_KEY, DEVICE_TOKEN, USER


@dataclass
class GitHubReceiver:
    origin: str
    client_secret: str = field(repr=False)
    grants: dict = field(default_factory=dict, repr=False)
    access: dict = field(default_factory=dict, repr=False)
    attempts: int = 0

    def grant(
        self,
        flow,
        *,
        account=1,
        email="verified@example.test",
        verified=True,
        name="Provider Name",
    ):
        code = uuid4().hex
        addresses = (
            [{"email": email, "verified": verified, "primary": True}] if email else []
        )
        self.grants[code] = {
            "redirect": flow.get("redirect_uri", [None])[0],
            "challenge": flow["code_challenge"][0],
            "profile": {
                "id": account,
                "login": f"octo-{account}",
                "name": name,
                "bio": "Portable OAuth",
                "access_token": self.client_secret,
            },
            "emails": addresses,
        }
        return code


@pytest.fixture
async def github_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    token = uuid4().hex * 2
    monkeypatch.setenv("JWT_PRIVATE_KEY", token)
    monkeypatch.setenv("JWT_PUBLIC_KEY", token)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    monkeypatch.setenv("NODE_ENV", "production")
    stub = GitHubReceiver("", uuid4().hex)

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = head[0].split(" ", 2)
            pairs = (line.split(": ", 1) for line in head[1:] if line)
            headers = {name.lower(): value for name, value in pairs}
            status, data = 200, {}
            if method == "POST" and path == "/token":
                stub.attempts += 1
                form = parse_qs(
                    (await reader.readexactly(int(headers["content-length"]))).decode()
                )
                grant = stub.grants.get(form.get("code", [None])[0])
                verifier = form.get("code_verifier", [""])[0]
                actual = (
                    urlsafe_b64encode(sha256(verifier.encode()).digest())
                    .decode()
                    .rstrip("=")
                )
                if (
                    grant is not None
                    and form.get("client_id") == ["local-client"]
                    and form.get("client_secret") == [stub.client_secret]
                    and form.get("grant_type") == ["authorization_code"]
                    and headers.get("content-type")
                    == "application/x-www-form-urlencoded"
                    and grant["redirect"] == form.get("redirect_uri", [None])[0]
                    and grant["challenge"] == actual
                ):
                    del stub.grants[form["code"][0]]
                    access_token = uuid4().hex
                    stub.access[f"Bearer {access_token}"] = grant
                    data = {"access_token": access_token}
                else:
                    data = {"error": "bad_verification_code"}
            elif method == "GET" and (
                grant := stub.access.get(headers.get("authorization"))
            ):
                data = grant["profile"] if path == "/profile" else grant["emails"]
            else:
                status = 400
            body = json.dumps(data).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nX-Private-Diagnostic: {stub.client_secret}\r\nConnection: close\r\n\r\n".encode()
                + body
            )
            await writer.drain()
        except asyncio.IncompleteReadError:
            return
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with server:
        stub.origin = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        yield stub


async def test_github_oauth_matches_the_original_provider_on_loopback(github_stub):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_GITHUB_OAUTH_JS_DIR")
    if not node or not fixture:
        pytest.skip("The TypeScript GitHub OAuth fixture is required")
    module = Path(fixture, "dist/provider.js").resolve()
    assert module.is_file()
    redirect = "https://app.example.test/callback"
    verifier = uuid4().hex
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    state = "paired-state"
    settings = {
        "client_id": "local-client",
        "client_secret": github_stub.client_secret,
        "authorize_endpoint": github_stub.origin + "/authorize",
        "token_endpoint": github_stub.origin + "/token",
        "user_endpoint": github_stub.origin + "/profile",
        "emails_endpoint": github_stub.origin + "/emails",
    }
    native = GitHubOAuth(**settings)
    native_url = native.get_authorize_url(OAuthAuthorizeParams(state, redirect, challenge))
    sample = parse_qs(urlsplit(native_url).query)
    native_code = github_stub.grant(sample, account=42)
    node_code = github_stub.grant(sample, account=42)
    script = """
import { readFileSync } from 'node:fs';
const { getAuthorizeUrl, verify } = await import(process.argv[1]);
const fixture = JSON.parse(readFileSync(0, 'utf8'));
const url = getAuthorizeUrl({ redirectUri: fixture.redirect, state: fixture.state, codeChallenge: fixture.challenge });
const { oauthData, ...profile } = await verify(fixture.code, fixture.verifier, fixture.redirect);
const rejected = await verify(fixture.code, fixture.verifier, fixture.redirect);
process.stdout.write(JSON.stringify({ url, profile, rejected: rejected === null }) + '\\n');
"""
    try:
        profile = await native.verify(native_code, verifier, redirect)
        assert profile is not None
        public = {key: value for key, value in profile.items() if key != "oauthData"}
        assert await native.verify(native_code, verifier, redirect) is None
        process = await asyncio.create_subprocess_exec(
            node,
            "--input-type=module",
            "--eval",
            script,
            module.as_uri(),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env={
                "PATH": os.environ.get("PATH", os.defpath),
                "OAUTH_GITHUB_CLIENT_ID": settings["client_id"],
                "OAUTH_GITHUB_CLIENT_SECRET": settings["client_secret"],
                "OAUTH_GITHUB_AUTHORIZE_URL": settings["authorize_endpoint"],
                "OAUTH_GITHUB_TOKEN_URL": settings["token_endpoint"],
                "OAUTH_GITHUB_USER_URL": settings["user_endpoint"],
                "OAUTH_GITHUB_EMAILS_URL": settings["emails_endpoint"],
            },
        )
        content = json.dumps(
            {
                "redirect": redirect,
                "state": state,
                "challenge": challenge,
                "code": node_code,
                "verifier": verifier,
            }
        ).encode()
        output, diagnostics = await asyncio.wait_for(process.communicate(content), 25)
        assert process.returncode == 0, "The TypeScript GitHub OAuth fixture did not complete"
        credentials_hidden = github_stub.client_secret.encode() not in output + diagnostics
        assert credentials_hidden
        original = json.loads(output.splitlines()[-1])
        expected_url = urlsplit(native_url)
        actual_url = urlsplit(original["url"])
        assert actual_url._replace(query="") == expected_url._replace(query="")
        assert parse_qs(actual_url.query) == sample
        assert original["profile"] == public and original["rejected"]
    finally:
        await native.close()


async def test_github_oauth_reports_safe_scoped_failures(
    resource_database, github_stub, caplog
):
    app = _app(resource_database, github_stub)
    analytics = Analytics(app.state.bonds)
    events = asyncio.Queue()

    class Recorder:
        async def identify(self, user):
            pass

        async def page(self, page):
            pass

        async def track(self, event):
            await events.put(event)

    analytics.set_provider(Recorder())
    provider = OAuth(app.state.bonds).get_provider("github")
    assert isinstance(provider, GitHubOAuth)
    verifier = uuid4().hex
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip("=")
    redirect = "https://app.example.test/login"
    flow = {"redirect_uri": [redirect], "code_challenge": [challenge]}
    async with app.router.lifespan_context(app):
        code = github_stub.grant(flow)
        github_stub.grants[code]["profile"].update(
            id=42.0, login=None, email="public@example.test"
        )
        github_stub.grants[code]["emails"] = {"private": github_stub.client_secret}
        profile = await provider.verify(code, verifier, redirect)
        assert profile is not None
        assert profile["username"] == "42@github" and profile["oauthId"] == "42"
        assert profile["email"] == "public@example.test" and profile["emailVerified"]
        assert await provider.verify(code, verifier, redirect) is None
        invalid = github_stub.grant(flow)
        github_stub.grants[invalid]["profile"]["id"] = True
        with pytest.raises(RuntimeError, match="no valid user ID"):
            await provider.verify(invalid, verifier, redirect)
    observed = [await asyncio.wait_for(events.get(), 2) for _ in range(3)]
    assert [entry["properties"] for entry in observed] == [
        {"bond": "oauth-github", "operation": operation, "errorName": failure}
        for operation, failure in (
            ("getEmails", "Error"),
            ("exchangeCodeForTokens", "OAuthGrantRejected"),
            ("getUserInfo", "OAuthResponseError"),
        )
    ]
    leaked = (
        github_stub.client_secret in caplog.text or github_stub.client_secret in str(observed)
    )
    assert not leaked


def _app(database, stub, *other_resources):
    settings = {
        "client_id": "local-client",
        "client_secret": stub.client_secret,
        "authorize_endpoint": stub.origin + "/authorize",
        "token_endpoint": stub.origin + "/token",
        "user_endpoint": stub.origin + "/profile",
        "emails_endpoint": stub.origin + "/emails",
    }

    class UnverifiedEmailProvider(GitHubOAuth):
        server_name = "unverified"

        async def verify(self, code, code_verifier=None, redirect_uri=None):
            profile = await super().verify(code, code_verifier, redirect_uri)
            if profile is not None:
                profile.update(email="verified@example.test", emailVerified=False)
            return profile

    return from_environment(
        database,
        [USER, *other_resources],
        named_providers={
            "oauth": {
                "github": GitHubOAuth(**settings),
                "unverified": UnverifiedEmailProvider(**settings),
            }
        },
    )


async def initiate(client, path="/login", provider="github"):
    response = await client.get(
        f"/api/users/oauth/{provider}", params={"redirect_to": path}
    )
    assert (
        response.status_code == 302 and response.headers["cache-control"] == "no-store"
    )
    assert all(
        "HttpOnly" in cookie and "Secure" in cookie and "__Host-oauth_" in cookie
        for cookie in response.headers.get_list("set-cookie")
    )
    flow = parse_qs(urlsplit(response.headers["location"]).query)
    assert flow["client_id"] == ["local-client"]
    assert flow["scope"] == ["read:user user:email"] and flow[
        "code_challenge_method"
    ] == ["S256"]
    return flow


async def callback(client, flow, code, **changes):
    return await client.post(
        "/api/users/log-in/oauth",
        json={"server": "github", "code": code, "state": flow["state"][0], **changes},
    )


async def test_oauth_round_trip_signed_state_pkce_and_repeat_identity(
    resource_database, github_stub, caplog
):
    caplog.set_level("DEBUG", logger="httpcore")
    app = _app(resource_database, github_stub)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.example.test"
        ) as client,
    ):
        assert Secrets(app.state.bonds).get_secret_definition(
            "OAUTH_GITHUB_CLIENT_SECRET"
        )
        absent = await client.get("/api/users/oauth/unused")
        assert absent.status_code == 404
        flow = await initiate(client, "//untrusted.example")
        assert flow["redirect_uri"] == ["https://app.example.test"]
        rejected = await callback(client, flow, "unused", state="incorrect")
        assert (
            rejected.status_code == 403
            and rejected.json()["errorKey"] == "user.error.oauthStateMismatch"
        )
        assert github_stub.attempts == 0
        assert all(
            "Max-Age=0" in item for item in rejected.headers.get_list("set-cookie")
        )
        flow = await initiate(client)
        rejected = await callback(client, flow, "unused", server="other")
        assert rejected.status_code == 403 and github_stub.attempts == 0
        flow = await initiate(client, "/login?from=account")
        assert flow["redirect_uri"] == ["https://app.example.test/login?from=account"]
        code = github_stub.grant(flow)
        signed_in = await callback(
            client,
            flow,
            code,
            redirect_uri="https://untrusted.example",
            codeVerifier="ignored",
        )
        assert signed_in.status_code == 200 and "authorization" in signed_in.headers
        user = signed_in.json()["props"]
        assert (
            user["username"] == "octo-1@github"
            and user["email"] == "verified@example.test"
            and user["emailVerified"]
        )
        assert user["oauthServer"] == "github" and user["bio"] == "Portable OAuth"
        assert "oauthId" not in user and "oauthData" not in user
        assert (await client.get("/api/users/me")).json()["user"]["id"] == user["id"]
        assert (await callback(client, flow, code)).status_code == 403
        flow = await initiate(client)
        returning = await callback(
            client, flow, github_stub.grant(flow, name="Updated upstream")
        )
        assert (
            returning.status_code == 200
            and returning.json()["props"]["id"] == user["id"]
        )
        assert returning.json()["props"]["name"] == user["name"]
        flow = await initiate(client)
        bad_code = await callback(client, flow, "unknown-code")
        assert (
            bad_code.status_code == 403
            and bad_code.json()["errorKey"] == "user.error.oauthVerificationFailed"
        )
        saved = await app.state.store.find_one("users", id=user["id"])
        exposed = github_stub.client_secret in str(saved["oauthData"])
        assert not exposed
    leaked = github_stub.client_secret in caplog.text
    assert not leaked


async def test_verified_oauth_claim_replaces_prior_credentials_and_enforces_two_factor(
    resource_database, github_stub
):
    app = _app(resource_database, github_stub, API_KEY, DEVICE_TOKEN)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.example.test"
        ) as client,
    ):
        local = await client.post(
            "/api/users",
            json={
                "username": "preexisting",
                "email": "verified@example.test",
                "password": "valid-test-password",
            },
        )
        assert local.status_code == 201
        user_id = local.json()["props"]["id"]
        old_authorization = local.headers["authorization"]
        device = await app.state.store.find_one("devices", userId=user_id)
        old_api = await app.state.bonds.require("api-key").create(user_id, "previous")
        old_device = await app.state.bonds.require("device-auth-token").issue(
            device["id"]
        )
        await app.state.store.update("users", {"twoFactorEnabled": True}, id=user_id)
        await app.state.store.update(
            "usersSecrets",
            {
                "pendingTwoFactorSecret": uuid4().hex,
                "twoFactorSecret": uuid4().hex,
                "passwordResetToken": uuid4().hex,
            },
            id=user_id,
        )
        flow = await initiate(client, provider="unverified")
        denied = await callback(
            client, flow, github_stub.grant(flow, verified=False), server="unverified"
        )
        assert (
            denied.status_code == 409
            and denied.json()["errorKey"] == "user.error.oauthEmailCollision"
        )
        flow = await initiate(client)
        owner = await callback(client, flow, github_stub.grant(flow))
        assert owner.status_code == 200 and owner.json()["props"]["id"] == user_id
        assert (
            owner.json()["props"]["emailVerified"]
            and not owner.json()["props"]["twoFactorEnabled"]
        )
        assert (
            await client.get(
                "/api/users/me", headers={"Authorization": old_authorization}
            )
        ).status_code == 401
        assert (
            await app.state.bonds.require("api-key").verify(old_api.plaintext) is None
        )
        assert (
            await app.state.bonds.require("device-auth-token").verify(
                old_device.plaintext
            )
            is None
        )
        private = await app.state.store.find_one("usersSecrets", id=user_id)
        assert all(
            private[name] is None
            for name in (
                "passwordHash",
                "twoFactorSecret",
                "pendingTwoFactorSecret",
                "passwordResetToken",
            )
        )
        stale = await client.post(
            "/api/users/log-in",
            json={"username": "preexisting", "password": "valid-test-password"},
        )
        assert stale.status_code == 403
        flow = await initiate(client)
        different = await callback(client, flow, github_stub.grant(flow, account=2))
        assert different.status_code == 409
        await app.state.store.update("users", {"twoFactorEnabled": True}, id=user_id)
        flow = await initiate(client)
        requires_two_factor = await callback(client, flow, github_stub.grant(flow))
        assert (
            requires_two_factor.status_code == 403
            and requires_two_factor.json()["twoFactorRequired"]
        )
        assert "authorization" not in requires_two_factor.headers
