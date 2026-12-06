"""Verify Apple and Microsoft OAuth credentials, signatures, and issuer pinning."""

import asyncio
import json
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
    create_apple_client_secret,
)
from molecule_api.bonds.microsoft_oauth import MicrosoftOAuth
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
            ).query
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
        keys[:] = [key_document(active, "new")]
        rotated = signed(active, "new", "client-id", APPLE_ISSUER)
        assert (await provider.get_user_info(rotated))["sub"] == "account-id"
        assert calls.count("/keys") == 2
        for invalid in [
            signed(active, "new", "wrong-audience", APPLE_ISSUER),
            signed(active, "new", "client-id", "https://wrong-issuer.example"),
            signed(active, "new", "client-id", APPLE_ISSUER, exp=1),
            signed(old, "new", "client-id", APPLE_ISSUER),
        ]:
            with pytest.raises(OAuthTransportError, match="signature or claims"):
                await provider.verify_id_token(invalid)
        assert calls.count("/keys") == 2
        with pytest.raises(ValueError, match="lifetime"):
            create_apple_client_secret(
                "team-id", "client-id", "client-key", pem, lifetime_seconds=0
            )
        with pytest.raises(OAuthConfigurationError, match="Could not sign"):
            create_apple_client_secret("team-id", "client-id", "client-key", "invalid")
    finally:
        await provider.close()
    assert auth_checks and all(auth_checks)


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
    try:
        flow = parse_qs(
            urlsplit(
                single.get_authorize_url(
                    OAuthAuthorizeParams(
                        "csrf", "https://app.example.test/login", "challenge"
                    )
                )
            ).query
        )
        assert flow["response_mode"] == ["query"]
        grant = await single.exchange_code_for_tokens(
            "accepted", "https://app.example.test/login", "verifier"
        )
        assert (await single.get_user_info(grant.access_token))[
            "name"
        ] == "Graph Member"
        assert (await single.refresh_access_token(grant.refresh_token)).expires_in == 90
        assert (await single.verify_id_token(grant.id_token))["tid"] == allowed
        assert (await enterprise.verify_id_token(tokens[other]))["tid"] == other
        assert (await consumer.verify_id_token(tokens[personal]))["tid"] == personal
        for provider, token in [
            (single, tokens[other]),
            (enterprise, tokens[personal]),
            (consumer, tokens[allowed]),
        ]:
            with pytest.raises(OAuthTransportError, match="tenant does not match"):
                await provider.verify_id_token(token)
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
