"""Sign Apple client credentials and verify the identity token after code exchange."""

import os
import re
from collections.abc import Mapping
from time import time
from typing import cast

import httpx
import jwt
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ec import (
    SECP256R1,
    EllipticCurvePrivateKey,
)

from molecule_api.bonds.oauth_http import OAuthHttp, authorize_url, oauth_data
from molecule_api.bonds.oauth_signing_keys import OAuthSigningKeys
from molecule_api.oauth import (
    OAuthAuthorizeParams,
    OAuthConfigurationError,
    OAuthProfile,
    OAuthTransportError,
)
from molecule_api.secrets import SecretDefinition

APPLE_ISSUER = "https://appleid.apple.com"
APPLE_MAX_SECRET_LIFETIME = 15_777_000


class AppleOAuthCodeRejectedError(OAuthTransportError):
    """Apple rejected the authorization code."""


def create_apple_client_secret(
    team_id: str,
    client_id: str,
    key_id: str,
    private_key: str,
    *,
    lifetime_seconds: int = 300,
) -> str:
    if not all((team_id, client_id, key_id, private_key)):
        raise OAuthConfigurationError(
            "Apple client secrets require the team ID, client ID, key ID, and private key."
        )
    if (
        type(lifetime_seconds) is not int
        or not 1 <= lifetime_seconds <= APPLE_MAX_SECRET_LIFETIME
    ):
        raise ValueError(
            "Apple client-secret lifetime must be an integer from 1 to 15777000 seconds."
        )
    issued = int(time())
    try:
        pem = private_key.replace("\\n", "\n").encode()
        key = serialization.load_pem_private_key(pem, password=None)
        if not isinstance(key, EllipticCurvePrivateKey) or not isinstance(
            key.curve, SECP256R1
        ):
            raise TypeError("Apple client credentials require a P-256 key.")
        return jwt.encode(
            {
                "iss": team_id,
                "sub": client_id,
                "aud": APPLE_ISSUER,
                "iat": issued,
                "exp": issued + lifetime_seconds,
            },
            key,
            algorithm="ES256",
            headers={"kid": key_id},
        )
    except (ValueError, TypeError, UnsupportedAlgorithm, jwt.PyJWTError):
        raise OAuthConfigurationError(
            "Could not sign an Apple client-secret JWT."
        ) from None


class AppleOAuth:
    server_name = "apple"
    secret_definitions = (
        SecretDefinition(
            "OAUTH_APPLE_CLIENT_ID",
            "Apple Services ID or app bundle ID.",
            help_url="https://developer.apple.com/account/resources/",
        ),
        SecretDefinition("OAUTH_APPLE_TEAM_ID", "Apple Developer team ID."),
        SecretDefinition("OAUTH_APPLE_KEY_ID", "Apple Sign in key identifier."),
        SecretDefinition(
            "OAUTH_APPLE_PRIVATE_KEY", "Apple Sign in P-256 private key PEM."
        ),
    )

    def __init__(
        self,
        *,
        client_id: str | None = None,
        team_id: str | None = None,
        key_id: str | None = None,
        private_key: str | None = None,
        authorize_endpoint: str = APPLE_ISSUER + "/auth/authorize",
        token_endpoint: str = APPLE_ISSUER + "/auth/token",
        jwks_endpoint: str = APPLE_ISSUER + "/auth/keys",
    ) -> None:
        self._client = (
            os.environ.get("OAUTH_APPLE_CLIENT_ID", "")
            if client_id is None
            else client_id
        )
        self._team = (
            os.environ.get("OAUTH_APPLE_TEAM_ID", "") if team_id is None else team_id
        )
        self._key_id = (
            os.environ.get("OAUTH_APPLE_KEY_ID", "") if key_id is None else key_id
        )
        self._private = (
            os.environ.get("OAUTH_APPLE_PRIVATE_KEY", "")
            if private_key is None
            else private_key
        )
        self._authorize = authorize_endpoint
        self._token = token_endpoint
        self._signing_keys = OAuthSigningKeys(jwks_endpoint)
        self._http = OAuthHttp()

    def get_authorization_url(
        self,
        *,
        state: str,
        redirect_uri: str,
        scope: str = "name email",
        nonce: str | None = None,
        response_mode: str | None = None,
    ) -> str:
        if not self._client or not state.strip() or not redirect_uri:
            raise OAuthConfigurationError(
                "Apple authorization requires the client ID, state, and redirect URI."
            )
        effective = response_mode if response_mode is not None else (
            "form_post" if re.search(r"\b(?:email|name)\b", scope, re.ASCII) else "query"
        )
        url = authorize_url(
            self._authorize,
            {
                "client_id": self._client,
                "state": state,
                "redirect_uri": redirect_uri,
                "response_type": "code id_token",
                "response_mode": effective,
                "scope": scope,
                "nonce": nonce,
            },
        )
        return url if scope else str(httpx.URL(url).copy_set_param("scope", ""))

    def get_authorize_url(self, params: OAuthAuthorizeParams) -> str | None:
        if not self._client:
            return None
        if not params.state.strip():
            raise ValueError("OAuth state is required.")
        return authorize_url(
            self._authorize,
            {
                "client_id": self._client,
                "state": params.state,
                "redirect_uri": params.redirect_uri or os.environ.get("APP_ORIGIN"),
                "response_type": "code",
                "response_mode": "form_post",
                "scope": "name email",
            },
        )

    async def _request_tokens(
        self, grant: Mapping[str, str | None], *, identity: bool
    ) -> dict[str, object]:
        secret = create_apple_client_secret(
            self._team, self._client, self._key_id, self._private
        )
        reply = await self._http.exchange(
            self._token, {"client_id": self._client, "client_secret": secret, **grant}
        )
        if identity and reply.status_code == 400:
            rejection = oauth_data(reply, "code exchange")
            if (
                isinstance(rejection, dict)
                and rejection.get("error") == "invalid_grant"
            ):
                raise AppleOAuthCodeRejectedError("Apple OAuth rejected the authorization code.")
        if not reply.is_success:
            raise OAuthTransportError(
                f"Apple OAuth token endpoint returned HTTP {reply.status_code}."
            )
        data = oauth_data(reply, "code exchange" if identity else "token refresh")
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("access_token"), str)
            or not data["access_token"]
        ):
            raise OAuthTransportError(
                "Apple OAuth token response omitted the access token."
            )
        if identity and (
            not isinstance(data.get("id_token"), str) or not data["id_token"]
        ):
            raise OAuthTransportError("Apple OAuth code exchange omitted the ID token.")
        return data

    async def exchange_code_for_tokens(
        self, code: str, redirect_uri: str | None = None
    ) -> dict[str, object]:
        return await self._request_tokens(
            {
                "code": code,
                "grant_type": "authorization_code",
                "redirect_uri": redirect_uri or os.environ.get("APP_ORIGIN"),
            },
            identity=True,
        )

    async def refresh_access_token(self, refresh_token: str) -> dict[str, object]:
        return await self._request_tokens(
            {"refresh_token": refresh_token, "grant_type": "refresh_token"},
            identity=False,
        )

    async def verify_id_token(self, token: str) -> dict[str, object]:
        if not self._client:
            raise OAuthConfigurationError(
                "OAUTH_APPLE_CLIENT_ID is required to verify ID tokens."
            )
        claims, _ = await self._signing_keys.verify(
            token, self._client, issuer=APPLE_ISSUER
        )
        return claims

    async def get_user_info(self, token: str) -> dict[str, object]:
        return await self.verify_id_token(token)

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None:
        try:
            tokens = await self.exchange_code_for_tokens(code, redirect_uri)
        except AppleOAuthCodeRejectedError:
            return None
        claims = await self.verify_id_token(cast(str, tokens["id_token"]))
        identity = cast(str, claims["sub"])
        email = claims.get("email")
        if not isinstance(email, str):
            email = None
        verified = claims.get("email_verified")
        profile: OAuthProfile = {
            "username": f"{email or identity}@apple",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": claims,
            "emailVerified": False,
        }
        if email is not None:
            profile["email"] = email
            profile["emailVerified"] = verified is True or verified == "true"
        return profile

    async def close(self) -> None:
        await self._http.close()
        await self._signing_keys.close()
