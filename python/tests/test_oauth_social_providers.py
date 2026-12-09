"""Verify the Discord, Facebook, and LinkedIn OAuth contracts over HTTP."""

import asyncio
import json
import os
import shutil
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.discord_oauth import DiscordOAuth
from molecule_api.bonds.facebook_oauth import FacebookOAuth
from molecule_api.bonds.linkedin_oauth import LinkedInOAuth
from molecule_api.bonds.oauth_http import OAuthResponseError
from molecule_api.oauth import (
    OAuth,
    OAuthAuthorizeParams,
    OAuthConfigurationError,
    OAuthTransportError,
)

PROVIDERS = {
    "discord": DiscordOAuth,
    "facebook": FacebookOAuth,
    "linkedin": LinkedInOAuth,
}
AUTHORIZE = {
    "discord": ("https://discord.com/oauth2/authorize", "identify email"),
    "facebook": ("https://www.facebook.com/dialog/oauth", "email,public_profile"),
    "linkedin": (
        "https://www.linkedin.com/oauth/v2/authorization",
        "openid profile email",
    ),
}
CLIENT_ID = "test client"
REDIRECT = "https://app.example.test/oauth?from=login"
APP_ORIGIN = "https://app.example.test"
STATE = "state & callback"
CHALLENGE = "test-challenge"
EMAIL = "member@example.test"
PICTURE = "https://images.example.test/photo.png"


def authorize_query(name, *, redirect=True):
    query = {
        "client_id": [CLIENT_ID],
        "response_type": ["code"],
        "scope": [AUTHORIZE[name][1]],
        "state": [STATE],
    }
    if redirect:
        query["redirect_uri"] = [REDIRECT]
    if name == "discord":
        query.update(code_challenge=[CHALLENGE], code_challenge_method=["S256"])
    return query


@pytest.mark.parametrize("name", PROVIDERS)
async def test_social_oauth_public_contract(name, monkeypatch):
    prefix = f"OAUTH_{name.upper()}"
    for suffix in (
        "CLIENT_ID",
        "CLIENT_SECRET",
        "AUTHORIZE_URL",
        "TOKEN_URL",
        "USER_URL",
    ):
        monkeypatch.delenv(f"{prefix}_{suffix}", raising=False)
    provider_type = PROVIDERS[name]
    provider = provider_type()
    configured = provider_type(client_id=CLIENT_ID)
    invalid = provider_type(
        client_id=CLIENT_ID, authorize_endpoint="https://hidden@example.test"
    )
    try:
        oauth = OAuth(BondRegistry())
        oauth.set_provider(configured)
        assert oauth.get_provider(name) is configured
        assert oauth.get_provider("unknown") is None
        assert [definition.key for definition in provider.secret_definitions] == [
            f"{prefix}_CLIENT_ID",
            f"{prefix}_CLIENT_SECRET",
        ]
        assert all(
            definition.required and definition.help_url
            for definition in provider.secret_definitions
        )
        assert provider.get_authorize_url(OAuthAuthorizeParams(STATE)) is None
        with pytest.raises(
            OAuthConfigurationError, match="client ID and secret are required"
        ):
            await provider.verify("private-code")
        with pytest.raises(
            OAuthConfigurationError, match="client ID and secret are required"
        ):
            await configured.verify("private-code")
        with pytest.raises(ValueError, match="OAuth state is required"):
            configured.get_authorize_url(OAuthAuthorizeParams(" \t"))
        with pytest.raises(OAuthConfigurationError, match="HTTP or HTTPS"):
            invalid.get_authorize_url(OAuthAuthorizeParams(STATE))
        url = urlsplit(
            configured.get_authorize_url(
                OAuthAuthorizeParams(STATE, code_challenge=CHALLENGE)
            )
        )
        assert url._replace(query="").geturl() == AUTHORIZE[name][0]
        assert parse_qs(url.query) == authorize_query(name, redirect=False)
        query = parse_qs(
            urlsplit(configured.get_authorize_url(OAuthAuthorizeParams(STATE))).query
        )
        assert "code_challenge" not in query and "code_challenge_method" not in query
    finally:
        await asyncio.gather(provider.close(), configured.close(), invalid.close())


def profile_cases(name):
    if name == "discord":
        identity = "member/42"
        profile = {
            "id": identity,
            "username": "portable",
            "global_name": "Portable Member",
            "email": EMAIL,
            "verified": True,
            "avatar": "hash/42",
        }
        reduced = {
            "id": identity,
            "username": "portable",
            "email": EMAIL,
            "verified": "true",
        }
        public = {
            "username": "portable@discord",
            "name": "Portable Member",
            "email": EMAIL,
            "emailVerified": True,
            "avatar": "https://cdn.discordapp.com/avatars/member%2F42/hash%2F42.png",
        }
        fallback = {
            "username": "portable@discord",
            "name": "portable",
            "email": EMAIL,
            "emailVerified": False,
        }
    elif name == "facebook":
        identity = "42"
        profile = {
            "id": identity,
            "name": "Portable Member",
            "email": EMAIL,
            "email_verified": True,
            "picture": {"data": {"url": PICTURE, "is_silhouette": False}},
        }
        reduced = {
            "id": identity,
            "picture": {"data": {"url": PICTURE, "is_silhouette": True}},
        }
        public = {
            "username": f"{EMAIL}@facebook",
            "name": "Portable Member",
            "email": EMAIL,
            "emailVerified": False,
            "avatar": PICTURE,
        }
        fallback = {"username": "42@facebook", "emailVerified": False}
    else:
        identity = "oidc-subject"
        profile = {
            "sub": identity,
            "name": "Portable Member",
            "email": EMAIL,
            "email_verified": True,
            "picture": PICTURE,
        }
        reduced = {
            "sub": identity,
            "given_name": "Portable",
            "family_name": "Member",
            "email_verified": True,
        }
        public = {
            "username": f"{EMAIL}@linkedin",
            "name": "Portable Member",
            "email": EMAIL,
            "emailVerified": True,
            "avatar": PICTURE,
        }
        fallback = {
            "username": "oidc-subject@linkedin",
            "name": "Portable Member",
            "emailVerified": False,
        }
    id_key = "sub" if name == "linkedin" else "id"
    minimal = {id_key: identity, "verified": True, "email_verified": True}
    payloads = {"accepted": profile, "reduced": reduced, "minimal": minimal}
    expected = {
        key: {
            **fields,
            "oauthId": identity,
            "oauthServer": name,
            "oauthData": payloads[key],
        }
        for key, fields in {
            "accepted": public,
            "reduced": fallback,
            "minimal": {"username": f"{identity}@{name}", "emailVerified": False},
        }.items()
    }
    return payloads, expected, id_key


@pytest.mark.parametrize("name", PROVIDERS)
async def test_social_oauth_wire_protocol(
    name, monkeypatch, caplog, provider_http_fixture
):
    payloads, expected, id_key = profile_cases(name)
    failures = {
        "declined": (400, {"error": "invalid_grant"}, None),
        "tokenless": (200, {}, None),
        "misconfigured": (400, {"error": "invalid_client"}, "HTTP 400"),
        "unavailable": (503, {}, "HTTP 503"),
        "token-redirect": (307, {}, "HTTP 307"),
        "invalid-token": (
            200,
            {"access_token": "invalid token"},
            "invalid access token",
        ),
        "object-token": (200, {"access_token": {}}, "invalid access token"),
        "array-token": (200, {"access_token": []}, "invalid access token"),
        "bad-json": (200, b"not JSON", "invalid JSON"),
    }
    if name == "facebook":
        for subcode in (36007, 36008, 36009, 36010):
            failures[f"graph-{subcode}"] = (
                400,
                {
                    "error": {
                        "type": "OAuthException",
                        "code": 100,
                        "error_subcode": subcode,
                    }
                },
                None if subcode != 36010 else "HTTP 400",
            )
    profiles = {
        **{case: (200, profile, expected[case]) for case, profile in payloads.items()},
        "bad-id": (200, {id_key: 42}, "no valid user ID"),
        "blank-id": (200, {id_key: "  "}, "no valid user ID"),
        "invalid-profile": (200, [], "invalid object"),
        "profile-redirect": (307, {}, "HTTP 307"),
        "profile-unavailable": (503, {}, "HTTP 503"),
    }
    cases = {**failures, **profiles}
    codes = {case: uuid4().hex for case in cases}
    case_by_code = {code: case for case, code in codes.items()}
    tokens = {case: uuid4().hex for case in profiles}
    case_by_token = {f"Bearer {token}": case for case, token in tokens.items()}
    secret, verifier = uuid4().hex, uuid4().hex
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    caplog.set_level("DEBUG", logger="httpcore")
    requests = []

    async def reply(request):
        method, uri, headers = (
            request.method,
            request.url.raw_path.decode(),
            request.headers,
        )
        authorization = headers.get("authorization")
        if method == "POST" and uri == "/token":
            form = parse_qs(request.content.decode())
            case = case_by_code.get(form.get("code", [None])[0])
            requests.append(
                (
                    method,
                    uri,
                    headers["accept"],
                    headers["content-type"],
                    authorization,
                    form,
                )
            )
            if case in failures:
                status, payload, _ = failures[case]
            elif case in tokens:
                status, payload = 200, {"access_token": tokens[case]}
            else:
                status, payload = 401, {}
        elif method == "GET" and authorization in case_by_token:
            case = case_by_token[authorization]
            requests.append((method, uri, headers["accept"], authorization))
            status, payload, _ = profiles[case]
        else:
            requests.append((method, uri))
            status, payload = 401, {}
        response_headers = {
            "Content-Type": "application/json",
            "X-Private-Diagnostic": secret,
        }
        if status == 307:
            response_headers["Location"] = "/must-not-follow"
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        return httpx.Response(status, content=body, headers=response_headers)

    async with provider_http_fixture(reply) as base:
        prefix = f"OAUTH_{name.upper()}"
        path = "/profile" + (
            "?fields=id,name,email,picture.type(large)" if name == "facebook" else ""
        )
        environment = {
            f"{prefix}_CLIENT_ID": CLIENT_ID,
            f"{prefix}_CLIENT_SECRET": secret,
            f"{prefix}_AUTHORIZE_URL": base + "/authorize?source=parity",
            f"{prefix}_TOKEN_URL": base + "/token",
            f"{prefix}_USER_URL": base + path,
            "APP_ORIGIN": APP_ORIGIN,
        }
        for key, value in environment.items():
            monkeypatch.setenv(key, value)
        expected_query = {**authorize_query(name), "source": ["parity"]}
        expected_requests = []
        for case in cases:
            form = {
                "client_id": [CLIENT_ID],
                "client_secret": [secret],
                "code": [codes[case]],
                "redirect_uri": [APP_ORIGIN if case == "reduced" else REDIRECT],
            }
            if name != "facebook":
                form["grant_type"] = ["authorization_code"]
            if name == "discord":
                form["code_verifier"] = [verifier]
            expected_requests.append(
                (
                    "POST",
                    "/token",
                    "application/json",
                    "application/x-www-form-urlencoded",
                    None,
                    form,
                )
            )
            if case in tokens:
                expected_requests.append(
                    ("GET", path, "application/json", f"Bearer {tokens[case]}")
                )

        events = []

        class Recorder:
            def track_bond_failure(self, bond, operation, *, error_name):
                events.append((bond, operation, error_name))

        provider = PROVIDERS[name]()
        provider.set_default_analytics(Recorder())
        try:
            url = urlsplit(
                provider.get_authorize_url(
                    OAuthAuthorizeParams(STATE, REDIRECT, CHALLENGE)
                )
            )
            assert url._replace(query="").geturl() == base + "/authorize"
            assert parse_qs(url.query) == expected_query
            for case, (_, _, outcome) in cases.items():
                args = (codes[case], verifier, None if case == "reduced" else REDIRECT)
                if isinstance(outcome, str):
                    error_type = (
                        OAuthTransportError
                        if outcome.startswith("HTTP")
                        else OAuthResponseError
                    )
                    with pytest.raises(error_type, match=outcome) as failure:
                        await provider.verify(*args)
                    assert not any(
                        value in str(failure.value)
                        for value in (
                            secret,
                            verifier,
                            *codes.values(),
                            *tokens.values(),
                        )
                    )
                else:
                    assert await provider.verify(*args) == outcome
        finally:
            await provider.close()
        assert requests == expected_requests
        bond = f"oauth-{name}"
        assert (bond, "exchangeCodeForTokens", "OAuthGrantRejected") in events
        assert (bond, "exchangeCodeForTokens", "OAuthTransportError") in events
        assert (bond, "exchangeCodeForTokens", "OAuthResponseError") in events
        assert (bond, "getUserInfo", "OAuthTransportError") in events
        assert (bond, "getUserInfo", "OAuthResponseError") in events
        sensitive = (secret, verifier, *codes.values(), *tokens.values())
        assert not any(value in caplog.text for value in sensitive)

        if fixture := os.getenv("MOLECULE_TEST_SOCIAL_OAUTH_JS_DIR"):
            # Both runtimes must independently satisfy the same receiver and profile assertions.
            await compare_typescript(
                name,
                fixture,
                environment,
                codes,
                verifier,
                expected_query,
                cases,
                sensitive,
            )
            assert requests == expected_requests * 2


async def compare_typescript(
    name, fixture, environment, codes, verifier, query, cases, sensitive
):
    node = shutil.which("node")
    assert node, "Node.js is required when the OAuth fixtures are configured"
    script = """
        import { readFileSync } from 'node:fs';
        const { name, codes, verifier, state, redirect, challenge } = JSON.parse(readFileSync(0, 'utf8'));
        const { getAuthorizeUrl, verify } = await import(`@molecule/api-oauth-${name}`);
        const authorization = getAuthorizeUrl({state, redirectUri: redirect, codeChallenge: challenge});
        const results = {};
        for (const [test, code] of Object.entries(codes)) {
          try { results[test] = await verify(code, verifier, test === 'reduced' ? undefined : redirect); }
          catch (error) { results[test] = 'failure'; }
        }
        process.stdout.write(JSON.stringify({authorization, results}) + '\\n');
    """
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "--eval",
        script,
        cwd=fixture,
        env={"PATH": os.environ.get("PATH", os.defpath), **environment},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps(
        {
            "name": name,
            "codes": codes,
            "verifier": verifier,
            "state": STATE,
            "redirect": REDIRECT,
            "challenge": CHALLENGE,
        }
    ).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 20)
    assert process.returncode == 0, (
        "The published TypeScript OAuth provider did not complete"
    )
    assert not any(value.encode() in output + diagnostics for value in sensitive)
    result = json.loads(output.splitlines()[-1])
    assert parse_qs(urlsplit(result["authorization"]).query) == query
    assert result["results"] == {
        case: "failure" if isinstance(outcome, str) else outcome
        for case, (_, _, outcome) in cases.items()
    }


@pytest.mark.parametrize("name", PROVIDERS)
async def test_social_oauth_live_when_configured(name):
    prefix = f"OAUTH_{name.upper()}"
    client_id, secret = (
        os.getenv(f"{prefix}_{field}") for field in ("CLIENT_ID", "CLIENT_SECRET")
    )
    if not client_id or not secret:
        pytest.skip(f"{name} OAuth client credentials are unavailable")
    provider_type = PROVIDERS[name]
    provider = provider_type(
        client_id=client_id,
        client_secret=secret,
        authorize_endpoint=provider_type.endpoints[0],
        token_endpoint=provider_type.endpoints[1],
        user_endpoint=provider_type.endpoints[2],
    )
    code = os.getenv(f"MOLECULE_TEST_{prefix}_CODE")
    verifier = os.getenv(f"MOLECULE_TEST_{prefix}_CODE_VERIFIER")
    redirect = os.getenv(f"MOLECULE_TEST_{prefix}_REDIRECT_URI") or os.getenv(
        "APP_ORIGIN"
    )
    try:
        profile = await provider.verify(code or uuid4().hex, verifier, redirect)
        if code:
            assert (
                profile is not None
                and profile["oauthServer"] == name
                and profile["oauthId"]
            )
        else:
            assert profile is None
    finally:
        await provider.close()
