"""Normalize Google OAuth profiles using the provider's verified-email flags."""

from molecule_api.bonds.oauth_http import ProfileOAuth
from molecule_api.oauth import OAuthProfile, OAuthTransportError
from molecule_api.secrets import SecretDefinition


class GoogleOAuth(ProfileOAuth):
    server_name = "google"
    environment_prefix = "OAUTH_GOOGLE"
    endpoints = (
        "https://accounts.google.com/o/oauth2/v2/auth",
        "https://www.googleapis.com/oauth2/v4/token",
        "https://www.googleapis.com/oauth2/v3/userinfo",
    )
    scope = "openid email profile"
    secret_definitions = (
        SecretDefinition(
            "OAUTH_GOOGLE_CLIENT_ID",
            "Google OAuth client ID.",
            help_url="https://console.cloud.google.com/apis/credentials",
        ),
        SecretDefinition(
            "OAUTH_GOOGLE_CLIENT_SECRET",
            "Google OAuth client secret.",
            help_url="https://console.cloud.google.com/apis/credentials",
        ),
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
        subject = profile.get("sub")
        if not isinstance(subject, str) or not subject.strip():
            raise OAuthTransportError("Google profile has no valid user ID.")
        raw_email = profile.get("email")
        email = raw_email if isinstance(raw_email, str) and raw_email else None
        normalized: OAuthProfile = {
            "username": f"{email or subject}@google",
            "oauthServer": self.server_name,
            "oauthId": subject,
            "oauthData": profile,
            "emailVerified": False,
        }
        if email:
            normalized["email"] = email
            normalized["emailVerified"] = (
                profile.get("email_verified") is True
                or profile.get("verified_email") is True
            )
        name = profile.get("name")
        if not isinstance(name, str) or not name:
            parts = (profile.get("given_name"), profile.get("family_name"))
            name = " ".join(
                part for part in parts if isinstance(part, str) and part
            ).strip()
        if name:
            normalized["name"] = name
        if isinstance(avatar := profile.get("picture"), str) and avatar:
            normalized["avatar"] = avatar
        return normalized
