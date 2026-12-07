"""Verify generic OAuth 2.0 requests and redacted errors at the HTTP boundary."""

import asyncio
import json
from base64 import b64encode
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
