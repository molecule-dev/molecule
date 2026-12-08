"""Verify Apple and Microsoft OAuth credentials, signatures, and issuer pinning."""

import asyncio
import json
import os
import shutil
from pathlib import Path
from time import time
from typing import NamedTuple
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa

from molecule_api.bonds.apple_oauth import (
    APPLE_ISSUER,
    AppleOAuth,
    AppleOAuthCodeRejectedError,
    create_apple_client_secret,
)
from molecule_api.bonds.microsoft_oauth import (
    MicrosoftOAuth,
    MicrosoftOAuthCodeRejectedError,
)
from molecule_api.oauth import (
    OAuthAuthorizeParams,
    OAuthConfigurationError,
    OAuthTransportError,
)


class IssuerStub(NamedTuple):
    origin: str
    keys: list
    calls: list
    auth_checks: list
    behavior: dict
    secret: str

    def __repr__(self) -> str:
        return f"IssuerStub(origin={self.origin!r})"


def key_document(key, key_id, **metadata):
    raw = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return {**raw, "kid": key_id, "alg": "RS256", "use": "sig", **metadata}


def signed(key, key_id, audience, issuer, **metadata):
    issued = int(time())
    return jwt.encode(
        {
            "sub": "account-id",
            "aud": audience,
            "iss": issuer,
            "iat": issued - 10,
            "exp": issued + 300,
            **metadata,
        },
        key,
        algorithm="RS256",
        headers={"kid": key_id},
    )


@pytest.fixture(scope="module")
def signing_material():
    return [
        rsa.generate_private_key(public_exponent=65537, key_size=2048) for _ in range(2)
    ]


@pytest.fixture
async def issuer_stub(monkeypatch, caplog):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    caplog.set_level("DEBUG", logger="httpcore")
    auth_token, refresh_token, client_secret = uuid4().hex, uuid4().hex, uuid4().hex
    keys, calls, auth_checks = [], [], []
    behavior = {"token": "", "public": None, "exchange_ok": False}

    async def accept(reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, uri, _ = head[0].split(" ", 2)
            path = urlsplit(uri).path
            pairs = (line.split(": ", 1) for line in head[1:] if line)
            headers = {key.lower(): value for key, value in pairs}
            calls.append(path)
            status, data = 200, {}
            if method == "GET" and path == "/keys":
                data = {"keys": keys}
            elif method == "GET" and path == "/rotated-keys" and "rotated_keys" in behavior:
                data = {"keys": behavior["rotated_keys"]}
            elif (
                method == "GET"
                and path == "/profile"
                and headers.get("authorization") == f"Bearer {auth_token}"
            ):
                data = {
                    "id": "graph-account",
                    "mail": "graph@example.test",
                    "displayName": "Graph Member",
                }
            elif method == "POST" and path == "/token":
                form = parse_qs(
                    (await reader.readexactly(int(headers["content-length"]))).decode()
                )
                if behavior["public"] is not None:
                    credential = form.get("client_secret", [""])[0]
                    try:
                        payload = jwt.decode(
                            credential,
                            behavior["public"],
                            algorithms=["ES256"],
                            audience=APPLE_ISSUER,
                            issuer="team-id",
                        )
                        authentic = (
                            payload["sub"] == "client-id"
                            and form.get("client_id") == ["client-id"]
                            and jwt.get_unverified_header(credential)["kid"]
                            == "client-key"
                        )
                    except (jwt.PyJWTError, KeyError):
                        authentic = False
                else:
                    authentic = form.get("client_secret") == [
                        client_secret
                    ] and form.get("client_id") == ["client-id"]
                auth_checks.append(authentic)
                if (
                    authentic
                    and form.get("grant_type") == ["refresh_token"]
                    and form.get("refresh_token") == [refresh_token]
                ):
                    data = {
                        "access_token": auth_token,
                        "token_type": "Bearer",
                        "expires_in": 90,
                    }
                elif (
                    authentic
                    and form.get("code") == ["accepted"]
                    and form.get("redirect_uri") == ["https://app.example.test/login"]
                    and (
                        not behavior.get("verifier")
                        or form.get("code_verifier") == [behavior["verifier"]]
                    )
                ):
                    behavior["exchange_ok"] = True
                    data = {
                        "access_token": auth_token,
                        "id_token": behavior["token"],
                        "refresh_token": refresh_token,
                    }
                else:
                    status, data = (
                        400,
                        {"error": "invalid_grant", "error_description": client_secret},
                    )
            else:
                status = 400
            body = json.dumps(data).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nX-Private-Diagnostic: {client_secret}\r\nConnection: close\r\n\r\n".encode()
                + body
            )
            await writer.drain()
        except asyncio.IncompleteReadError:
            return
        finally:
            writer.close()
            await writer.wait_closed()

    listener = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with listener:
        origin = f"http://127.0.0.1:{listener.sockets[0].getsockname()[1]}"
        yield IssuerStub(origin, keys, calls, auth_checks, behavior, client_secret)
    leaked = (
        client_secret in caplog.text
        or auth_token in caplog.text
        or refresh_token in caplog.text
    )
    assert not leaked


async def test_apple_form_post_client_signature_identity_token_and_key_rotation(
    signing_material, issuer_stub
):
    old, active = signing_material
    origin, keys, calls, auth_checks, behavior, _ = issuer_stub
    keys[:] = [key_document(old, "old")]
    client_key = ec.generate_private_key(ec.SECP256R1())
    pem = client_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    behavior["public"] = client_key.public_key()
    behavior["token"] = signed(
        old,
        "old",
        "client-id",
        APPLE_ISSUER,
        email="apple@example.test",
        email_verified="true",
    )
    provider = AppleOAuth(
        client_id="client-id",
        team_id="team-id",
        key_id="client-key",
        private_key=pem.replace("\n", "\\n"),
        authorize_endpoint=origin + "/authorize",
        token_endpoint=origin + "/token",
        jwks_endpoint=origin + "/keys",
    )
    uri = "https://app.example.test/login"
    try:
        start = parse_qs(
            urlsplit(
                provider.get_authorize_url(
                    OAuthAuthorizeParams("csrf", uri, "unused-pkce")
                )
            ).query
        )
        assert start == {
            "client_id": ["client-id"],
            "state": ["csrf"],
            "redirect_uri": [uri],
            "response_type": ["code"],
            "response_mode": ["form_post"],
            "scope": ["name email"],
        }
        direct = parse_qs(
            urlsplit(
                provider.get_authorization_url(
                    state="csrf", redirect_uri=uri, scope="", nonce="nonce-value"
                )
            ).query,
            keep_blank_values=True,
        )
        assert (
            direct["response_type"] == ["code id_token"]
            and direct["response_mode"] == ["query"]
            and direct["nonce"] == ["nonce-value"]
        )
        account = await provider.verify("accepted", redirect_uri=uri)
        assert (
            account["oauthId"] == "account-id"
            and account["emailVerified"]
            and account["email"] == "apple@example.test"
        )
        assert (
            not {"id_token", "access_token", "refresh_token"}
            & account["oauthData"].keys()
        )
        assert calls.count("/keys") == 1 and behavior["exchange_ok"]
        grant = await provider.exchange_code_for_tokens("accepted", uri)
        refreshed = await provider.refresh_access_token(grant["refresh_token"])
        assert refreshed["expires_in"] == 90
        assert await provider.verify("declined", redirect_uri=uri) is None
        with pytest.raises(AppleOAuthCodeRejectedError):
            await provider.exchange_code_for_tokens("declined", uri)
        keys[:] = [key_document(active, "new")]
        rotated = signed(active, "new", "client-id", APPLE_ISSUER)
        rotated_identity = await provider.get_user_info(rotated)
        assert rotated_identity["sub"] == "account-id"
        assert calls.count("/keys") == 2
        invalid_tokens = [
            signed(active, "new", "wrong-audience", APPLE_ISSUER),
            signed(active, "new", "client-id", "https://wrong-issuer.example"),
            signed(active, "new", "client-id", APPLE_ISSUER, exp=1),
            signed(old, "new", "client-id", APPLE_ISSUER),
        ]
        for invalid in invalid_tokens:
            with pytest.raises(OAuthTransportError, match="signature or claims"):
                await provider.verify_id_token(invalid)
        assert calls.count("/keys") == 2
        node = shutil.which("node")
        fixture = os.getenv("MOLECULE_TEST_PROFILE_OAUTH_JS_DIR")
        if node and fixture and Path(fixture, "apple", "dist/index.js").is_file():
            behavior["rotated_keys"] = keys[:]
            keys[:] = [key_document(old, "old")]
            original = await _original_apple_identity(
                node,
                Path(fixture, "apple"),
                origin,
                uri,
                pem,
                rotated,
                invalid_tokens,
                (grant["access_token"], grant["refresh_token"], grant["id_token"], issuer_stub.secret),
            )
            assert original == {
                "account": account,
                "authorization": start,
                "direct": direct,
                "refreshed": refreshed["expires_in"],
                "rotated": rotated_identity,
                "rejected": [True] * 6,
                "keyRequests": 2,
            }
            assert calls.count("/keys") == 3 and calls.count("/rotated-keys") == 1
        with pytest.raises(ValueError, match="lifetime"):
            create_apple_client_secret(
                "team-id", "client-id", "client-key", pem, lifetime_seconds=0
            )
        with pytest.raises(OAuthConfigurationError, match="Could not sign"):
            create_apple_client_secret("team-id", "client-id", "client-key", "invalid")
    finally:
        await provider.close()
    assert auth_checks and all(auth_checks)


async def _original_apple_identity(
    node, fixture, origin, redirect, private_key, rotated, invalid, credentials
):
    script = r"""
        import { readFileSync } from 'node:fs';
        import {
          exchangeCodeForTokens, getAuthorizationUrl, getAuthorizeUrl, getUserInfo,
          refreshAccessToken, verify, verifyIdToken,
        } from './dist/index.js';
        const { origin, redirect, privateKey, rotated, invalid } = JSON.parse(readFileSync(0, 'utf8'));
        Object.assign(process.env, {
          OAUTH_APPLE_CLIENT_ID: 'client-id', OAUTH_APPLE_TEAM_ID: 'team-id',
          OAUTH_APPLE_KEY_ID: 'client-key', OAUTH_APPLE_PRIVATE_KEY: privateKey,
        });
        let keyRequests = 0;
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (url, options) => {
          const endpoint = String(url);
          if (endpoint === 'https://appleid.apple.com/auth/token') {
            return originalFetch(origin + '/token', options);
          }
          if (endpoint === 'https://appleid.apple.com/auth/keys') {
            return originalFetch(origin + (++keyRequests === 1 ? '/keys' : '/rotated-keys'), options);
          }
          throw Error('The original provider selected an unexpected URL');
        };
        function authorizationQuery(result) {
          const url = new URL(result);
          if (url.origin !== 'https://appleid.apple.com' || url.pathname !== '/auth/authorize') {
            throw Error('The original provider selected an unexpected authorization URL');
          }
          return Object.fromEntries([...url.searchParams.keys()].map(key => [key, url.searchParams.getAll(key)]));
        }
        const authorization = authorizationQuery(getAuthorizeUrl({ state: 'csrf', redirectUri: redirect, codeChallenge: 'unused-pkce' }));
        const direct = authorizationQuery(getAuthorizationUrl({state: 'csrf', redirectUri: redirect, scope: '', nonce: 'nonce-value'}));
        const account = await verify('accepted', undefined, redirect);
        const grant = await exchangeCodeForTokens('accepted', redirect);
        const refreshed = await refreshAccessToken(grant.refresh_token);
        const rejected = [(await verify('declined', undefined, redirect)) === null];
        try { await exchangeCodeForTokens('declined', redirect); rejected.push(false); }
        catch (error) { rejected.push(error.response?.data?.error === 'invalid_grant'); }
        const identity = await getUserInfo(rotated);
        for (const token of invalid) {
          try { await verifyIdToken(token); rejected.push(false); }
          catch { rejected.push(true); }
        }
        process.stdout.write(JSON.stringify({
          authorization, direct, account, refreshed: refreshed.expires_in, rotated: identity,
          rejected, keyRequests,
        }) + '\n');
    """
    runner = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    data = json.dumps({
        "origin": origin, "redirect": redirect, "privateKey": private_key,
        "rotated": rotated, "invalid": invalid,
    }).encode()
    output, diagnostics = await asyncio.wait_for(runner.communicate(data), 20)
    assert runner.returncode == 0, "The original Apple identity run did not complete"
    sensitive = (*credentials, rotated, *invalid, *private_key.splitlines()[1:-1])
    assert not any(value.encode() in output + diagnostics for value in sensitive)
    return json.loads(output.splitlines()[-1])


async def test_microsoft_refresh_and_signed_directory_restrictions(
    signing_material, issuer_stub
):
    key, _ = signing_material
    origin, keys, _, auth_checks, behavior, secret = issuer_stub
    allowed = str(uuid4())
    other = str(uuid4())
    personal = "9188040d-6c67-4c5b-b112-36a304b66dad"
    authority_url = "https://login.microsoftonline.com/{}/v2.0"
    keys[:] = [
        key_document(key, "directory-key", issuer=authority_url.format("{tenantid}"))
    ]
    parameters = {
        "client_id": "client-id",
        "client_secret": secret,
        "token_endpoint": origin + "/token",
        "user_endpoint": origin + "/profile",
        "jwks_endpoint": origin + "/keys",
    }
    single = MicrosoftOAuth(tenant_id=allowed, **parameters)
    enterprise = MicrosoftOAuth(tenant_id="organizations", **parameters)
    consumer = MicrosoftOAuth(tenant_id="consumers", **parameters)
    tokens = {
        tid: signed(
            key, "directory-key", "client-id", authority_url.format(tid), tid=tid
        )
        for tid in (allowed, other, personal)
    }
    behavior["token"] = tokens[allowed]
    verifier = uuid4().hex
    behavior["verifier"] = verifier
    redirect = "https://app.example.test/login"
    try:
        flow = parse_qs(
            urlsplit(
                single.get_authorize_url(
                    OAuthAuthorizeParams(
                        "csrf", redirect, "challenge"
                    )
                )
            ).query
        )
        assert flow["response_mode"] == ["query"]
        grant = await single.exchange_code_for_tokens("accepted", redirect, verifier)
        profile = await single.get_user_info(grant.access_token)
        assert profile["name"] == "Graph Member"
        refreshed = await single.refresh_access_token(grant.refresh_token)
        assert refreshed.expires_in == 90
        with pytest.raises(MicrosoftOAuthCodeRejectedError):
            await single.exchange_code_for_tokens("declined", redirect, verifier)
        approved = [
            await provider.verify_id_token(token)
            for provider, token in [
                (single, grant.id_token),
                (enterprise, tokens[other]),
                (consumer, tokens[personal]),
            ]
        ]
        assert [claims["tid"] for claims in approved] == [allowed, other, personal]
        for provider, token in [
            (single, tokens[other]),
            (enterprise, tokens[personal]),
            (consumer, tokens[allowed]),
        ]:
            with pytest.raises(OAuthTransportError, match="tenant does not match"):
                await provider.verify_id_token(token)
        node = shutil.which("node")
        fixture = os.getenv("MOLECULE_TEST_PROFILE_OAUTH_JS_DIR")
        if node and fixture and Path(fixture, "microsoft", "dist/index.js").is_file():
            original = await _original_microsoft_identity(
                node,
                Path(fixture, "microsoft"),
                origin,
                allowed,
                secret,
                redirect,
                verifier,
                [tokens[allowed], tokens[other], tokens[personal]],
                (grant.access_token, grant.refresh_token),
            )
            authorization = urlsplit(
                single.get_authorization_url(state="csrf", redirect_uri=redirect)
            )
            assert original == {
                "authorization": (
                    authorization._replace(query="").geturl(), parse_qs(authorization.query)
                ),
                "profile": profile,
                "refreshExpiry": refreshed.expires_in,
                "approved": approved,
                "rejected": [True, True, True, True],
            }
        wrong_key = MicrosoftOAuth(tenant_id=allowed, **parameters)
        try:
            keys[:] = [
                key_document(key, "directory-key", issuer=authority_url.format(other))
            ]
            with pytest.raises(OAuthTransportError, match="signing key issuer"):
                await wrong_key.verify_id_token(tokens[allowed])
        finally:
            await wrong_key.close()
    finally:
        await asyncio.gather(single.close(), enterprise.close(), consumer.close())
    assert auth_checks and all(auth_checks)


async def _original_microsoft_identity(
    node, fixture, origin, allowed, secret, redirect, verifier, tokens, credentials
):
    script = r"""
        import { readFileSync } from 'node:fs';
        import { createMicrosoftProvider, MicrosoftOAuthCodeRejectedError } from './dist/index.js';
        const { origin, allowed, secret, redirect, verifier, tokens } = JSON.parse(readFileSync(0, 'utf8'));
        const authorities = [allowed, 'organizations', 'consumers'];
        const routes = new Map([
          [`https://login.microsoftonline.com/${allowed}/oauth2/v2.0/token`, '/token'],
          ['https://graph.microsoft.com/v1.0/me', '/profile'],
          ...authorities.map(tenant => [`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`, '/keys']),
        ]);
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (url, options) => {
          const route = routes.get(String(url));
          if (!route) throw Error('The original provider selected an unexpected URL');
          return originalFetch(origin + route, options);
        };
        const providers = authorities.map(tenantId => createMicrosoftProvider({
          tenantId, clientId: 'client-id', clientSecret: secret,
        }));
        const single = providers[0];
        const authorization = single.getAuthorizationUrl({ state: 'csrf', redirectUri: redirect });
        const grant = await single.exchangeCodeForTokens('accepted', redirect, verifier);
        const profile = await single.getUserInfo(grant.accessToken);
        const refreshed = await single.refreshAccessToken(grant.refreshToken);
        let codeRejected = false;
        try { await single.exchangeCodeForTokens('declined', redirect, verifier); }
        catch (error) { codeRejected = error instanceof MicrosoftOAuthCodeRejectedError; }
        const approved = await Promise.all(providers.map((provider, i) => provider.verifyIdToken(tokens[i])));
        const rejected = await Promise.all(providers.map(async (provider, i) => {
          try { await provider.verifyIdToken(tokens[(i + 1) % tokens.length]); }
          catch { return true; }
          return false;
        }));
        process.stdout.write(JSON.stringify({
          authorization, profile, refreshExpiry: refreshed.expiresIn, approved, rejected: [codeRejected, ...rejected],
        }) + '\n');
    """
    runner = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", script, cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath)},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    data = json.dumps({
        "origin": origin, "allowed": allowed, "secret": secret,
        "redirect": redirect, "verifier": verifier, "tokens": tokens,
    }).encode()
    output, diagnostics = await asyncio.wait_for(runner.communicate(data), 20)
    assert runner.returncode == 0, "The original Microsoft identity run did not complete"
    assert not any(
        value.encode() in output + diagnostics
        for value in (secret, verifier, *tokens, *credentials)
    )
    original = json.loads(output.splitlines()[-1])
    authorization = urlsplit(original.pop("authorization"))
    query = parse_qs(authorization.query)
    original["authorization"] = authorization._replace(
        query=""
    ).geturl(), query
    return original
