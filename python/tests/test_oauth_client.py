"""Verify generic OAuth 2.0 requests and redacted errors at the HTTP boundary."""

import asyncio
import json
import os
import shutil
from base64 import b64encode
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.generic_oauth_client import GenericOAuthClient
from molecule_api.oauth import OAuthConfigurationError, OAuthTransportError
from molecule_api.oauth_client import (
    AuthorizationUrlOptions,
    OAuthClients,
    OAuthConfig,
    RequestOptions,
    TokenExchangeOptions,
)


async def _verify_node_oauth(payload):
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/bonds/oauth-client/generic/src/provider.ts"
    if not node or not source.is_file():
        if os.getenv("CI"):
            pytest.fail("The Node OAuth provider is required in CI", pytrace=False)
        return False
    probe = """
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    const {createProvider} = await import(process.argv[1]);
    const data = JSON.parse(readFileSync(0,'utf8'));
    Date.now = () => 1764547200000;
    const provider = createProvider({clientAuthMethod:data.authMethod,userAgent:'OAuth-Test'});
    const config = {
      id:'sample', clientId:'client', clientSecret:data.secret,
      authorizationUrl:data.endpoint+'/auth?source=fixture', tokenUrl:data.endpoint+'/token',
      revocationUrl:data.endpoint+'/revoke', redirectUri:data.redirect,
      scopes:['read','write'], scopeDelimiter:',',
    };
    const url = new URL(provider.getAuthorizationUrl(config,{
      state:data.state, codeChallenge:'challenge', additionalParams:{prompt:'consent',empty:''},
    }));
    assert.deepEqual(Object.fromEntries(url.searchParams),{
      source:'fixture',client_id:'client',redirect_uri:data.redirect,response_type:'code',
      scope:'read,write',state:data.state,code_challenge:'challenge',code_challenge_method:'S256',
      prompt:'consent',empty:'',
    });
    const token = await provider.getToken(config,data.code,{
      codeVerifier:'pkce',additionalParams:{audience:'local receiver'},
    });
    assert.deepEqual(token,{accessToken:data.token,refreshToken:data.refresh,tokenType:'Bearer',
      expiresIn:60,expiresAt:'2025-12-01T00:01:00.000Z',scope:'read write'});
    const refreshed = await provider.refreshToken(config,data.refresh);
    assert.deepEqual(refreshed,{accessToken:data.token,tokenType:'Bearer',expiresIn:60,
      expiresAt:token.expiresAt});
    assert.deepEqual(await provider.request(token,data.endpoint+'/resource',{
      method:'PATCH',headers:{'X-Parity':'true'},body:{title:'fixture'},
    }),{ok:true});
    assert.equal(await provider.request(token,data.endpoint+'/text'),'normal text');
    await provider.revokeToken(config,data.refresh);
    function safeError(pattern) {
      return error => pattern.test(String(error)) &&
        [data.secret,data.token,data.refresh,data.code].every(value => !String(error).includes(value));
    }
    await assert.rejects(provider.getToken(config,'vendor-error'),safeError(/reported an error/));
    await assert.rejects(provider.getToken(config,'missing'),safeError(/missing access_token/));
    await assert.rejects(provider.getToken(config,'refused'),safeError(/403/));
    await assert.rejects(provider.getToken(config,'bad-json'),safeError(/invalid JSON/));
    await assert.rejects(provider.getToken(config,'bad-expiry'),safeError(/invalid expiration/));
    await assert.rejects(provider.request(token,data.endpoint+'/redirect'),safeError(/307/));
    const zero = await provider.getToken(config,'zero-expiry');
    assert.equal(zero.expiresIn,0);
    assert.equal(zero.expiresAt,'2025-12-01T00:00:00.000Z');
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", probe, source.as_uri(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL, env={"PATH": os.environ.get("PATH", os.defpath)},
    )
    try:
        await asyncio.wait_for(child.communicate(json.dumps(payload).encode()), 15)
    except TimeoutError:
        if child.returncode is None:
            child.kill()
            await child.wait()
        pytest.fail("The isolated Node OAuth wire fixture timed out", pytrace=False)
    if child.returncode != 0:
        pytest.fail("The Node OAuth wire fixture disagreed with the contract", pytrace=False)
    return True


@pytest.mark.parametrize("auth_method", ("body", "header"))
async def test_generic_oauth_against_local_provider(auth_method, caplog, monkeypatch):
    secret, token, refresh, code, state = (uuid4().hex for _ in range(5))
    redirect = "https://app.example.test/callback"
    expected_basic = "Basic " + b64encode(f"client:{secret}".encode()).decode()
    verified = set()
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    caplog.set_level("DEBUG", logger="httpcore")

    async def accept(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, target, _ = lines[0].split(" ", 2)
            headers: dict[str, str] = {}
            for line in filter(None, lines[1:]):
                name, value = line.split(": ", 1)
                headers[name.lower()] = value
            body = await reader.readexactly(int(headers.get("content-length", 0)))
            path = urlsplit(target).path
            status, content_type, extra = 200, "application/json", ""
            payload = b"{}"
            if method == "POST" and path in {"/token", "/revoke"}:
                fields = parse_qs(body.decode(), keep_blank_values=True)
                credentials_ok = (
                    headers.get("authorization") == expected_basic
                    and "client_secret" not in fields
                    if auth_method == "header"
                    else fields.get("client_id") == ["client"]
                    and fields.get("client_secret") == [secret]
                    and "authorization" not in headers
                )
                if not credentials_ok or headers.get("user-agent") != "OAuth-Test":
                    status = 401
                elif path == "/revoke" and fields.get("token") == [refresh]:
                    verified.add("revoke")
                    status, payload = 204, b""
                elif fields.get("grant_type") == ["refresh_token"] and fields.get(
                    "refresh_token"
                ) == [refresh]:
                    verified.add("refresh")
                    content_type = "application/x-www-form-urlencoded"
                    payload = urlencode(
                        {
                            "access_token": token,
                            "token_type": "Bearer",
                            "expires_in": 60,
                        }
                    ).encode()
                elif (
                    fields.get("code") == [code]
                    and fields.get("redirect_uri") == [redirect]
                    and fields.get("code_verifier") == ["pkce"]
                    and fields.get("audience") == ["local receiver"]
                ):
                    verified.add("code")
                    payload = json.dumps(
                        {
                            "access_token": token,
                            "refresh_token": refresh,
                            "expires_in": 60,
                            "scope": "read write",
                        }
                    ).encode()
                elif fields.get("code") == ["vendor-error"]:
                    payload = json.dumps(
                        {"error": "invalid_grant", "error_description": secret}
                    ).encode()
                elif fields.get("code") == ["refused"]:
                    status, payload = 403, secret.encode()
                elif fields.get("code") == ["bad-json"]:
                    payload = ('{"' + secret).encode()
                elif fields.get("code") == ["bad-expiry"]:
                    payload = json.dumps({"access_token": token, "expires_in": secret}).encode()
                elif fields.get("code") == ["zero-expiry"]:
                    payload = json.dumps({"access_token": token, "expires_in": 0}).encode()
            elif (
                path == "/resource"
                and method == "PATCH"
                and headers.get("authorization") == f"Bearer {token}"
                and headers.get("x-parity") == "true"
                and headers.get("content-type") == "application/json"
                and json.loads(body) == {"title": "fixture"}
            ):
                verified.add("resource")
                payload = b'{"ok":true}'
            elif (
                path == "/text"
                and method == "GET"
                and headers.get("authorization") == f"Bearer {token}"
            ):
                content_type, payload = "text/plain", b"normal text"
            elif path == "/redirect":
                status, extra = 307, "Location: /unexpected\r\n"
            elif path == "/unexpected":
                verified.add("redirect-followed")
            else:
                status = 400
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: {content_type}\r\nContent-Length: {len(payload)}\r\nX-Test-Diagnostic: {secret}\r\n{extra}Connection: close\r\n\r\n".encode()
                + payload
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    client = GenericOAuthClient(
        client_auth_method=auth_method,
        user_agent="OAuth-Test",
        clock=lambda: 1_764_547_200,
    )
    async with server:
        endpoint = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        config = OAuthConfig(
            "sample",
            "client",
            secret,
            endpoint + "/auth?source=fixture",
            endpoint + "/token",
            redirect,
            endpoint + "/revoke",
            ("read", "write"),
            ",",
        )
        scope = OAuthClients(BondRegistry())
        assert not scope.has_provider()
        scope.set_provider(client)
        try:
            url = scope.get_authorization_url(
                config,
                AuthorizationUrlOptions(
                    state=state,
                    code_challenge="challenge",
                    additional_params={"prompt": "consent", "empty": ""},
                ),
            )
            query = parse_qs(urlsplit(url).query, keep_blank_values=True)
            if query.pop("state", None) != [state]:
                raise AssertionError("OAuth state did not round-trip")
            assert query == {
                "source": ["fixture"],
                "client_id": ["client"],
                "redirect_uri": [redirect],
                "response_type": ["code"],
                "scope": ["read,write"],
                "code_challenge": ["challenge"],
                "code_challenge_method": ["S256"],
                "prompt": ["consent"],
                "empty": [""],
            }
            issued = await scope.get_token(
                config,
                code,
                TokenExchangeOptions("pkce", {"audience": "local receiver"}),
            )
            if issued.access_token != token or issued.refresh_token != refresh:
                raise AssertionError(
                    "The OAuth token response did not match the local fixture"
                )
            assert issued.scope == "read write" and issued.expires_in == 60
            assert issued.expires_at == "2025-12-01T00:01:00.000Z"
            renewed = await scope.refresh_token(config, refresh)
            assert (
                renewed.expires_at == issued.expires_at
                and renewed.token_type == "Bearer"
            )
            assert await scope.request(
                issued,
                endpoint + "/resource",
                RequestOptions("PATCH", {"X-Parity": "true"}, {"title": "fixture"}),
            ) == {"ok": True}
            assert await scope.request(issued, endpoint + "/text") == "normal text"
            await scope.revoke_token(config, refresh)
            with pytest.raises(OAuthTransportError, match="reported an error"):
                await scope.get_token(config, "vendor-error")
            with pytest.raises(OAuthTransportError, match="missing access_token"):
                await scope.get_token(config, "missing")
            with pytest.raises(OAuthTransportError, match="returned HTTP 403"):
                await scope.get_token(config, "refused")
            with pytest.raises(OAuthTransportError, match="returned HTTP 307"):
                await scope.request(issued, endpoint + "/redirect")
            with pytest.raises(OAuthTransportError, match="invalid JSON"):
                await scope.get_token(config, "bad-json")
            with pytest.raises(OAuthTransportError, match="invalid expiration"):
                await scope.get_token(config, "bad-expiry")
            zero = await scope.get_token(config, "zero-expiry")
            assert zero.expires_in == 0 and zero.expires_at == "2025-12-01T00:00:00.000Z"
            assert verified == {"code", "refresh", "resource", "revoke"}
            verified.clear()
            if await _verify_node_oauth({
                "endpoint": endpoint, "redirect": redirect, "authMethod": auth_method,
                "secret": secret, "token": token, "refresh": refresh, "code": code, "state": state,
            }):
                assert verified == {"code", "refresh", "resource", "revoke"}
            if any(
                value in caplog.text or value in repr(config) or value in repr(issued)
                for value in (secret, token, refresh, code)
            ):
                raise AssertionError(
                    "The OAuth client exposed a private value in diagnostics"
                )
        finally:
            await client.close()


async def test_generic_oauth_rejects_unsafe_configuration_without_leaking():
    client = GenericOAuthClient()
    config = OAuthConfig(
        "sample",
        "client",
        uuid4().hex,
        "file:///etc/test",
        "file:///etc/test",
        "https://app.example.test",
    )
    try:
        with pytest.raises(OAuthConfigurationError, match="HTTP or HTTPS"):
            client.get_authorization_url(config)
        with pytest.raises(
            OAuthConfigurationError, match="revocation URL is not configured"
        ):
            await client.revoke_token(config, uuid4().hex)
        with pytest.raises(OAuthTransportError, match="token exchange failed"):
            await client.get_token(config, uuid4().hex)
    finally:
        await client.close()
