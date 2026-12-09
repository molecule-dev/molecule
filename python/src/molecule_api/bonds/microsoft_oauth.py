"""Verify Microsoft authorization codes against the configured Entra tenant."""

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import cast
from urllib.parse import quote

from molecule_api.bonds.oauth_http import ProfileOAuth, authorize_url
from molecule_api.bonds.oauth_signing_keys import OAuthSigningKeys
from molecule_api.oauth import (
    OAuthConfigurationError,
    OAuthProfile,
    OAuthTransportError,
)
from molecule_api.secrets import SecretDefinition

_TENANT_GUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)
_PERSONAL_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad"
_MULTI_TENANT = {"common", "organizations", "consumers"}


@dataclass(frozen=True)
class MicrosoftTokens:
    access_token: str = field(repr=False)
    id_token: str | None = field(default=None, repr=False)
    refresh_token: str | None = field(default=None, repr=False)
    token_type: str = "Bearer"
    expires_in: int | float | None = None
    scope: str | None = None


class MicrosoftOAuthCodeRejectedError(OAuthTransportError):
    """Microsoft rejected the authorization code or PKCE verifier."""


def _tokens(data: Mapping[str, object]) -> MicrosoftTokens:
    return MicrosoftTokens(
        access_token=cast(str, data["access_token"]),
        id_token=data["id_token"] if isinstance(data.get("id_token"), str) else None,
        refresh_token=data["refresh_token"]
        if isinstance(data.get("refresh_token"), str)
        else None,
        token_type=data["token_type"]
        if isinstance(data.get("token_type"), str) and data["token_type"]
        else "Bearer",
        expires_in=data["expires_in"]
        if type(data.get("expires_in")) in {int, float}
        else None,
        scope=data["scope"] if isinstance(data.get("scope"), str) else None,
    )


class MicrosoftOAuth(ProfileOAuth):
    server_name = "microsoft"
    environment_prefix = "OAUTH_MICROSOFT"
    scope = "openid email profile User.Read"
    response_mode = "query"
    require_access_token = True
    secret_definitions = (
        SecretDefinition(
            "OAUTH_MICROSOFT_CLIENT_ID",
            "Microsoft app client ID.",
            help_url="https://entra.microsoft.com/",
        ),
        SecretDefinition(
            "OAUTH_MICROSOFT_CLIENT_SECRET",
            "Microsoft app client secret.",
            help_url="https://entra.microsoft.com/",
        ),
        SecretDefinition(
            "OAUTH_MICROSOFT_TENANT_ID",
            "Entra tenant identifier.",
            default="common",
            required=False,
        ),
    )

    def __init__(
        self,
        *,
        tenant_id: str | None = None,
        scope: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
        authorize_endpoint: str | None = None,
        token_endpoint: str | None = None,
        user_endpoint: str | None = None,
        jwks_endpoint: str | None = None,
        timeout: float = 15,
    ) -> None:
        self._tenant = (
            tenant_id or os.environ.get("OAUTH_MICROSOFT_TENANT_ID") or "common"
        )
        tenant = quote(self._tenant, safe="")
        origin = f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0"
        self.endpoints = (
            f"{origin}/authorize",
            f"{origin}/token",
            "https://graph.microsoft.com/v1.0/me",
        )
        self.scope = scope or self.scope
        self._keys = OAuthSigningKeys(
            jwks_endpoint
            or f"https://login.microsoftonline.com/{tenant}/discovery/v2.0/keys"
        )
        super().__init__(
            client_id=client_id,
            client_secret=client_secret,
            authorize_endpoint=authorize_endpoint,
            token_endpoint=token_endpoint,
            user_endpoint=user_endpoint,
            timeout=timeout,
        )

    def get_authorization_url(
        self, *, state: str, redirect_uri: str, scope: str | None = None
    ) -> str:
        if not state.strip():
            raise ValueError("OAuth state is required.")
        return authorize_url(
            self._authorize,
            {
                "client_id": self._client_id,
                "response_type": self.response_type,
                "redirect_uri": redirect_uri,
                "response_mode": self.response_mode,
                "scope": scope or self.scope,
                "state": state,
            },
        )

    async def exchange_code_for_tokens(
        self,
        code: str,
        redirect_uri: str | None = None,
        code_verifier: str | None = None,
    ) -> MicrosoftTokens:
        data = await self._exchange_code(code, code_verifier, redirect_uri)
        if data is None:
            raise MicrosoftOAuthCodeRejectedError("Microsoft OAuth rejected the authorization code.")
        return _tokens(data)

    async def refresh_access_token(self, refresh_token: str) -> MicrosoftTokens:
        data = await self._request_tokens(
            {"refresh_token": refresh_token, "grant_type": "refresh_token"},
            code_grant=False,
        )
        assert data is not None
        return _tokens(data)

    async def get_user_info(self, access_token: str) -> dict[str, str]:
        if not isinstance(access_token, str) or not access_token or any(
            not 33 <= ord(character) <= 126 for character in access_token
        ):
            raise OAuthTransportError("Microsoft Graph access token has an invalid format.")
        profile = await self._http.get(
            self._profile_url(), access_token, operation="profile lookup"
        )
        if not isinstance(profile, dict):
            raise OAuthTransportError(
                "Microsoft Graph profile returned an invalid object."
            )
        identity = profile.get("id")
        if not isinstance(identity, str) or not identity.strip():
            raise OAuthTransportError("Microsoft Graph profile has no valid user ID.")
        mailbox = (profile.get("mail"), profile.get("userPrincipalName"))
        email = next(
            (value for value in mailbox if isinstance(value, str) and value), None
        )
        name = profile.get("displayName")
        if not isinstance(name, str) or not name:
            parts = (profile.get("givenName"), profile.get("surname"))
            name = " ".join(
                part for part in parts if isinstance(part, str) and part
            ).strip()
        properties = {"id": identity}
        if isinstance(email, str) and email:
            properties["email"] = email
        if name:
            properties["name"] = name
        return properties

    async def verify_id_token(self, token: str) -> dict[str, object]:
        if not self._client_id:
            raise OAuthConfigurationError(
                "OAUTH_MICROSOFT_CLIENT_ID is required to verify ID tokens."
            )
        claims, key_issuer = await self._keys.verify(
            token, self._client_id, strict_audience=True
        )
        directory = claims.get("tid")
        issuer = claims.get("iss")
        authority = self._tenant.lower()
        multi = authority in _MULTI_TENANT
        if not isinstance(directory, str) or not directory:
            raise OAuthTransportError("Microsoft ID token omitted its tenant.")
        if multi:
            personal = directory.lower() == _PERSONAL_TENANT
            if (
                not _TENANT_GUID.fullmatch(directory)
                or (authority == "organizations" and personal)
                or (authority == "consumers" and not personal)
            ):
                raise OAuthTransportError(
                    "Microsoft ID token tenant does not match the configured authority."
                )
        elif directory != self._tenant:
            raise OAuthTransportError(
                "Microsoft ID token tenant does not match the configured directory."
            )
        if issuer not in {
            f"https://login.microsoftonline.com/{directory}/v2.0",
            f"https://sts.windows.net/{directory}/",
        }:
            raise OAuthTransportError(
                "Microsoft ID token issuer does not match its directory."
            )
        if (key_issuer is not None or multi) and (
            not key_issuer or key_issuer.replace("{tenantid}", directory) != issuer
        ):
            raise OAuthTransportError(
                "Microsoft ID token signing key issuer does not match its directory."
            )
        public = {name: claims[name] for name in ("sub", "iss", "aud", "exp", "iat", "tid")}
        for name in ("email", "preferred_username", "name", "oid"):
            if isinstance(claims.get(name), str):
                public[name] = claims[name]
        return {**public, "claims": claims}

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None:
        try:
            tokens = await self.exchange_code_for_tokens(
                code, redirect_uri, code_verifier
            )
        except MicrosoftOAuthCodeRejectedError:
            return None
        profile = await self.get_user_info(tokens.access_token)
        identity = profile["id"]
        normalized: OAuthProfile = {
            "username": f"{profile.get('email', identity)}@microsoft",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": profile,
            "emailVerified": False,
        }
        if "email" in profile:
            normalized["email"] = profile["email"]
        if "name" in profile:
            normalized["name"] = profile["name"]
        return normalized

    async def close(self) -> None:
        await super().close()
        await self._keys.close()
