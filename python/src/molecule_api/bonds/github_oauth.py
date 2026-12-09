"""Exchange GitHub OAuth codes and normalize verified account identities."""

import logging
import os
from collections.abc import Mapping
from typing import cast

from molecule_api.analytics import Analytics
from molecule_api.bonds.oauth_http import (
    OAuthResponseError,
    ProfileOAuth,
    numeric_or_text_id,
)
from molecule_api.oauth import OAuthConfigurationError, OAuthProfile, OAuthTransportError
from molecule_api.secrets import SecretDefinition

_logger = logging.getLogger(__name__)


class GitHubOAuth(ProfileOAuth):
    server_name = "github"
    environment_prefix = "OAUTH_GITHUB"
    endpoints = (
        "https://github.com/login/oauth/authorize",
        "https://github.com/login/oauth/access_token",
        "https://api.github.com/user",
    )
    scope = "read:user user:email"
    response_type = None
    reject_invalid_grant = False
    secret_definitions = (
        SecretDefinition(
            "OAUTH_GITHUB_CLIENT_ID",
            "GitHub OAuth app client ID.",
            help_url="https://github.com/settings/developers",
        ),
        SecretDefinition(
            "OAUTH_GITHUB_CLIENT_SECRET",
            "GitHub OAuth app client secret.",
            help_url="https://github.com/settings/developers",
        ),
    )

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        authorize_endpoint: str | None = None,
        token_endpoint: str | None = None,
        user_endpoint: str | None = None,
        emails_endpoint: str | None = None,
        timeout: float = 15,
        analytics: Analytics | None = None,
    ) -> None:
        super().__init__(
            client_id=client_id,
            client_secret=client_secret,
            authorize_endpoint=authorize_endpoint,
            token_endpoint=token_endpoint,
            user_endpoint=user_endpoint,
            timeout=timeout,
        )
        self._emails = (
            emails_endpoint
            or os.environ.get("OAUTH_GITHUB_EMAILS_URL")
            or "https://api.github.com/user/emails"
        )
        self._analytics = analytics

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._analytics is None:
            self._analytics = analytics

    def _failure(self, operation: str, name: str) -> None:
        if self._analytics is not None:
            self._analytics.track_bond_failure("oauth-github", operation, error_name=name)

    def _missing_access_token(self, data: Mapping[str, object]) -> None:
        failure = (
            "OAuthGrantRejected"
            if data.get("error") == "bad_verification_code"
            else "OAuthResponseError"
        )
        self._failure("exchangeCodeForTokens", failure)
        _logger.warning("GitHub OAuth token response had no access token.")

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None:
        try:
            tokens = await self._exchange_code(code, code_verifier, redirect_uri)
        except (OAuthConfigurationError, OAuthTransportError) as error:
            self._failure("exchangeCodeForTokens", type(error).__name__)
            raise
        if tokens is None:
            return None
        token = cast(str, tokens["access_token"])
        try:
            profile = await self._request_profile(token)
            identity = numeric_or_text_id(profile.get("id"), "GitHub")
        except OAuthTransportError as error:
            self._failure("getUserInfo", type(error).__name__)
            raise
        login = profile.get("login")
        username = login if isinstance(login, str) and login else identity
        result: OAuthProfile = {
            "username": f"{username}@github",
            "oauthServer": self.server_name,
            "oauthId": identity,
            "oauthData": profile,
        }
        if isinstance(name := profile.get("name"), str) and name:
            result["name"] = name
        if isinstance(bio := profile.get("bio"), str) and bio:
            result["bio"] = bio
        if isinstance(avatar := profile.get("avatar_url"), str) and avatar:
            result["avatar"] = avatar
        if isinstance(email := profile.get("email"), str) and email:
            result.update(email=email, emailVerified=True)
        else:
            result["emailVerified"] = False
        if verified := await self._verified_email(token):
            result.update(email=verified, emailVerified=True)
        return result

    async def _verified_email(self, token: str) -> str | None:
        try:
            entries = await self._http.get(
                self._emails, token, operation="email lookup"
            )
            if not isinstance(entries, list):
                raise OAuthResponseError("GitHub OAuth returned an invalid email list.")
        except OAuthTransportError as error:
            self._failure("getEmails", "Error")
            _logger.warning(
                "GitHub OAuth email lookup failed (%s).", type(error).__name__
            )
            return None
        first = None
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("verified") is not True:
                continue
            email = entry.get("email")
            if isinstance(email, str) and email:
                if entry.get("primary") is True:
                    return email
                first = first or email
        return first
