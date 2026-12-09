"""Exchange Discord OAuth codes and normalize account profiles."""

from collections.abc import Mapping
from urllib.parse import quote

from molecule_api.bonds.oauth_http import OAuthResponseError, TrackedProfileOAuth
from molecule_api.oauth import OAuthProfile
from molecule_api.secrets import SecretDefinition


class DiscordOAuth(TrackedProfileOAuth):
    """Verify Discord users through the authorization-code flow."""

    server_name = "discord"
    environment_prefix = "OAUTH_DISCORD"
    endpoints = (
        "https://discord.com/oauth2/authorize",
        "https://discord.com/api/oauth2/token",
        "https://discord.com/api/users/@me",
    )
    scope = "identify email"
    secret_definitions = (
        SecretDefinition(
            "OAUTH_DISCORD_CLIENT_ID",
            "Discord OAuth client ID — Discord Developer Portal → Applications → "
            "OAuth2 → General; add your app origin as a Redirect URI.",
            help_url="https://discord.com/developers/applications",
            example="1234567890123456789",
        ),
        SecretDefinition(
            "OAUTH_DISCORD_CLIENT_SECRET",
            "Discord OAuth client secret — Shown under OAuth2 → General in the "
            "Discord Developer Portal.",
            help_url="https://discord.com/developers/applications",
        ),
    )

    def _normalize_profile(self, profile: Mapping[str, object]) -> OAuthProfile:
        identity = profile.get("id")
        if not isinstance(identity, str) or not identity.strip():
            raise OAuthResponseError("Discord profile has no valid user ID.")
        login = profile.get("username")
        username = login if isinstance(login, str) and login else None
        normalized: OAuthProfile = {
            "username": f"{username or identity}@discord",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": profile,
            "emailVerified": False,
        }
        if isinstance(email := profile.get("email"), str) and email:
            normalized["email"] = email
            normalized["emailVerified"] = profile.get("verified") is True

        display_name = profile.get("global_name")
        name = (
            display_name if isinstance(display_name, str) and display_name else username
        )
        if name:
            normalized["name"] = name

        if isinstance(avatar := profile.get("avatar"), str) and avatar:
            safe = "!'()*"
            identifier = quote(identity, safe=safe)
            avatar_hash = quote(avatar, safe=safe)
            normalized["avatar"] = (
                f"https://cdn.discordapp.com/avatars/{identifier}/{avatar_hash}.png"
            )
        return normalized
