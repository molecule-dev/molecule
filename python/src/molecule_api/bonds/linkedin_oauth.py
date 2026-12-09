"""Exchange LinkedIn OAuth codes and normalize OpenID Connect user profiles."""

from collections.abc import Mapping

from molecule_api.bonds.oauth_http import OAuthResponseError, TrackedProfileOAuth
from molecule_api.oauth import OAuthProfile
from molecule_api.secrets import SecretDefinition


class LinkedInOAuth(TrackedProfileOAuth):
    """Verify LinkedIn sign-in through its confidential OpenID Connect flow."""

    server_name = "linkedin"
    environment_prefix = "OAUTH_LINKEDIN"
    endpoints = (
        "https://www.linkedin.com/oauth/v2/authorization",
        "https://www.linkedin.com/oauth/v2/accessToken",
        "https://api.linkedin.com/v2/userinfo",
    )
    scope = "openid profile email"
    # LinkedIn restricts PKCE to approved native mobile clients.
    supports_pkce = False
    secret_definitions = (
        SecretDefinition(
            "OAUTH_LINKEDIN_CLIENT_ID",
            "LinkedIn client ID for Sign In with LinkedIn using OpenID Connect.",
            help_url="https://www.linkedin.com/developers/apps",
        ),
        SecretDefinition(
            "OAUTH_LINKEDIN_CLIENT_SECRET",
            "LinkedIn OAuth client secret.",
            help_url="https://www.linkedin.com/developers/apps",
        ),
    )

    def _normalize_profile(self, profile: Mapping[str, object]) -> OAuthProfile:
        subject = profile.get("sub")
        if not isinstance(subject, str) or not subject.strip():
            raise OAuthResponseError("LinkedIn profile has no valid user ID.")
        raw_email = profile.get("email")
        email = raw_email if isinstance(raw_email, str) and raw_email else None
        normalized: OAuthProfile = {
            "username": f"{email or subject}@linkedin",
            "oauthServer": self.server_name,
            "oauthId": subject,
            "oauthData": profile,
            "emailVerified": email is not None
            and profile.get("email_verified") is True,
        }
        if email:
            normalized["email"] = email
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
