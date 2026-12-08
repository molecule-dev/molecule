"""Normalize GitLab OAuth profiles and confirm primary mailbox ownership."""

import re
from datetime import datetime

from molecule_api.bonds.oauth_http import ProfileOAuth, numeric_or_text_id
from molecule_api.oauth import OAuthProfile
from molecule_api.secrets import SecretDefinition

_CONFIRMATION = re.compile(
    r"\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d"
    r"(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
    re.ASCII,
)


def _confirmed(value: object) -> bool:
    if not isinstance(value, str) or not _CONFIRMATION.fullmatch(value):
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


class GitLabOAuth(ProfileOAuth):
    server_name = "gitlab"
    environment_prefix = "OAUTH_GITLAB"
    endpoints = (
        "https://gitlab.com/oauth/authorize",
        "https://gitlab.com/oauth/token",
        "https://gitlab.com/api/v4/user",
    )
    scope = "read_user"
    secret_definitions = (
        SecretDefinition(
            "OAUTH_GITLAB_CLIENT_ID",
            "GitLab OAuth application ID.",
            help_url="https://gitlab.com/-/user_settings/applications",
        ),
        SecretDefinition(
            "OAUTH_GITLAB_CLIENT_SECRET",
            "GitLab OAuth client secret.",
            help_url="https://gitlab.com/-/user_settings/applications",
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
        identity = numeric_or_text_id(profile.get("id"), "GitLab")
        login = profile.get("username")
        username = login if isinstance(login, str) and login else identity
        normalized: OAuthProfile = {
            "username": f"{username}@gitlab",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": profile,
            "emailVerified": False,
        }
        if isinstance(email := profile.get("email"), str) and email:
            normalized["email"] = email
            normalized["emailVerified"] = _confirmed(profile.get("confirmed_at"))
        if isinstance(name := profile.get("name"), str) and name:
            normalized["name"] = name
        if isinstance(bio := profile.get("bio"), str) and bio:
            normalized["bio"] = bio
        if isinstance(avatar := profile.get("avatar_url"), str) and avatar:
            normalized["avatar"] = avatar
        return normalized
