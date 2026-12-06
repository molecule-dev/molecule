"""Verify Microsoft authorization codes against the configured Entra tenant."""

import os
from urllib.parse import quote

from molecule_api.bonds.oauth_http import ProfileOAuth
from molecule_api.oauth import OAuthProfile, OAuthTransportError
from molecule_api.secrets import SecretDefinition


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
        timeout: float = 15,
    ) -> None:
        tenant = quote(
            tenant_id or os.environ.get("OAUTH_MICROSOFT_TENANT_ID") or "common",
            safe="",
        )
        origin = f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0"
        self.endpoints = (
            f"{origin}/authorize",
            f"{origin}/token",
            "https://graph.microsoft.com/v1.0/me",
        )
        self.scope = scope or self.scope
        super().__init__(
            client_id=client_id,
            client_secret=client_secret,
            authorize_endpoint=authorize_endpoint,
            token_endpoint=token_endpoint,
            user_endpoint=user_endpoint,
            timeout=timeout,
        )

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None:
        result = await self._read_profile(code, code_verifier, redirect_uri)
        if result is None:
            return None
        _, profile = result
        identity = profile.get("id")
        if not isinstance(identity, str) or not identity.strip():
            raise OAuthTransportError("Microsoft Graph profile has no valid user ID.")
        email = profile.get("mail") or profile.get("userPrincipalName")
        name = profile.get("displayName")
        if not isinstance(name, str) or not name:
            parts = (profile.get("givenName"), profile.get("surname"))
            name = " ".join(
                part for part in parts if isinstance(part, str) and part
            ).strip()
        public = {"id": identity}
        if isinstance(email, str) and email:
            public["email"] = email
        if name:
            public["name"] = name
        normalized: OAuthProfile = {
            "username": f"{public.get('email', identity)}@microsoft",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": public,
            "emailVerified": False,
        }
        if "email" in public:
            normalized["email"] = public["email"]
        if name:
            normalized["name"] = name
        return normalized
