"""Exchange X OAuth codes with client authentication and read user profiles."""

from collections.abc import Mapping

import httpx

from molecule_api.bonds.oauth_http import ProfileOAuth
from molecule_api.oauth import OAuthProfile, OAuthTransportError
from molecule_api.secrets import SecretDefinition


class TwitterOAuth(ProfileOAuth):
    server_name = "twitter"
    environment_prefix = "OAUTH_TWITTER"
    endpoints = (
        "https://x.com/i/oauth2/authorize",
        "https://api.twitter.com/2/oauth2/token",
        "https://api.twitter.com/2/users/me",
    )
    scope = "users.read tweet.read"
    basic_client_auth = True
    secret_definitions = (
        SecretDefinition(
            "OAUTH_TWITTER_CLIENT_ID",
            "X OAuth client ID.",
            help_url="https://developer.x.com/en/portal/dashboard",
        ),
        SecretDefinition(
            "OAUTH_TWITTER_CLIENT_SECRET",
            "X OAuth client secret.",
            help_url="https://developer.x.com/en/portal/dashboard",
        ),
    )

    def _profile_url(self) -> str:
        try:
            endpoint = httpx.URL(self._user)
            if "user.fields" not in endpoint.params:
                endpoint = endpoint.copy_add_param(
                    "user.fields", "description,profile_image_url"
                )
        except httpx.InvalidURL:
            raise OAuthTransportError("The X profile endpoint is invalid.") from None
        return str(endpoint)

    def _code_rejected(self, data: Mapping[str, object]) -> bool:
        description = data.get("error_description")
        return super()._code_rejected(data) or (
            data.get("error") == "invalid_request"
            and isinstance(description, str)
            and "authorization code" in description.lower()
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
        _, payload = result
        profile = payload.get("data")
        if (
            not isinstance(profile, dict)
            or not isinstance(identity := profile.get("id"), str)
            or not identity.strip()
        ):
            raise OAuthTransportError("X OAuth profile has no valid user ID.")
        login = profile.get("username")
        username = login if isinstance(login, str) and login else identity
        normalized: OAuthProfile = {
            "username": f"{username}@twitter",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": profile,
            "emailVerified": False,
        }
        if isinstance(email := profile.get("email"), str) and email:
            normalized["email"] = email
        if isinstance(name := profile.get("name"), str) and name:
            normalized["name"] = name
        if isinstance(bio := profile.get("description"), str) and bio:
            normalized["bio"] = bio
        if isinstance(avatar := profile.get("profile_image_url"), str) and avatar:
            normalized["avatar"] = avatar.replace("_normal", "_400x400", 1)
        return normalized
