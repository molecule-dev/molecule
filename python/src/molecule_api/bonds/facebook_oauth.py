"""Exchange Facebook authorization codes and normalize Graph user profiles."""

from collections.abc import Mapping

from molecule_api.bonds.oauth_http import OAuthResponseError, TrackedProfileOAuth
from molecule_api.oauth import OAuthProfile
from molecule_api.secrets import SecretDefinition

_REJECTED_CODE_SUBCODES = {36007, 36008, 36009}


class FacebookOAuth(TrackedProfileOAuth):
    server_name = "facebook"
    environment_prefix = "OAUTH_FACEBOOK"
    endpoints = (
        "https://www.facebook.com/dialog/oauth",
        "https://graph.facebook.com/oauth/access_token",
        "https://graph.facebook.com/me?fields=id,name,email,picture.type(large)",
    )
    scope = "email,public_profile"
    # Standard server-side Facebook Login authenticates with the app secret.
    supports_pkce = False
    code_grant_type = None
    tokenless_invalid_grant_is_rejection = False
    secret_definitions = (
        SecretDefinition(
            "OAUTH_FACEBOOK_CLIENT_ID",
            "Facebook App ID — Meta for Developers → Your App → App Settings → "
            "Basic; add your app origin under Facebook Login → Settings → "
            "Valid OAuth Redirect URIs.",
            help_url="https://developers.facebook.com/apps/",
            example="123456789012345",
        ),
        SecretDefinition(
            "OAUTH_FACEBOOK_CLIENT_SECRET",
            "Facebook App Secret — Shown under App Settings → Basic in Meta for "
            "Developers.",
            help_url="https://developers.facebook.com/apps/",
        ),
    )

    def _code_rejected(self, data: Mapping[str, object]) -> bool:
        if super()._code_rejected(data):
            return True
        error = data.get("error")
        return (
            isinstance(error, dict)
            and error.get("type") == "OAuthException"
            and error.get("code") == 100
            and isinstance(subcode := error.get("error_subcode"), (int, float))
            and subcode in _REJECTED_CODE_SUBCODES
        )

    def _normalize_profile(self, profile: Mapping[str, object]) -> OAuthProfile:
        identity = profile.get("id")
        if not isinstance(identity, str) or not identity.strip():
            raise OAuthResponseError("Facebook profile has no valid user ID.")
        mailbox = profile.get("email")
        email = mailbox if isinstance(mailbox, str) and mailbox else None
        result: OAuthProfile = {
            "username": f"{email or identity}@facebook",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": profile,
            # Graph's /me endpoint does not include an email verification claim.
            "emailVerified": False,
        }
        if email:
            result["email"] = email
        if isinstance(name := profile.get("name"), str) and name:
            result["name"] = name
        picture = profile.get("picture")
        if (
            isinstance(picture, dict)
            and isinstance(data := picture.get("data"), dict)
            and data.get("is_silhouette") is not True
            and isinstance(avatar := data.get("url"), str)
            and avatar
        ):
            result["avatar"] = avatar
        return result
