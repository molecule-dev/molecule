"""Exchange GitHub OAuth codes and normalize verified account identities."""

import logging
import os

from molecule_api.bonds.oauth_http import (
    OAuthHttp,
    authorize_url,
    oauth_data,
)
from molecule_api.oauth import (
    OAuthAuthorizeParams,
    OAuthConfigurationError,
    OAuthProfile,
    OAuthTransportError,
)
from molecule_api.secrets import SecretDefinition

_logger = logging.getLogger(__name__)


class GitHubOAuth:
    server_name = "github"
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
    ) -> None:
        self._client_id = (
            os.environ.get("OAUTH_GITHUB_CLIENT_ID") if client_id is None else client_id
        )
        self._secret = (
            os.environ.get("OAUTH_GITHUB_CLIENT_SECRET")
            if client_secret is None
            else client_secret
        )
        self._authorize = (
            authorize_endpoint
            or os.environ.get("OAUTH_GITHUB_AUTHORIZE_URL")
            or "https://github.com/login/oauth/authorize"
        )
        self._tokens = (
            token_endpoint
            or os.environ.get("OAUTH_GITHUB_TOKEN_URL")
            or "https://github.com/login/oauth/access_token"
        )
        self._user = (
            user_endpoint
            or os.environ.get("OAUTH_GITHUB_USER_URL")
            or "https://api.github.com/user"
        )
        self._emails = (
            emails_endpoint
            or os.environ.get("OAUTH_GITHUB_EMAILS_URL")
            or "https://api.github.com/user/emails"
        )
        self._http = OAuthHttp(timeout)

    def get_authorize_url(self, params: OAuthAuthorizeParams) -> str | None:
        if not self._client_id:
            return None
        if not params.state.strip():
            raise ValueError("OAuth state is required.")
        return authorize_url(
            self._authorize,
            {
                "client_id": self._client_id,
                "redirect_uri": params.redirect_uri,
                "state": params.state,
                "scope": "read:user user:email",
                "code_challenge": params.code_challenge,
                "code_challenge_method": params.code_challenge_method
                if params.code_challenge
                else None,
            },
        )

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None:
        if not self._client_id or not self._secret:
            raise OAuthConfigurationError(
                "The GitHub OAuth client ID and secret are required."
            )
        reply = await self._http.exchange(
            self._tokens,
            {
                "client_id": self._client_id,
                "client_secret": self._secret,
                "code": code,
                "code_verifier": code_verifier,
                "grant_type": "authorization_code",
                "redirect_uri": redirect_uri or os.environ.get("APP_ORIGIN"),
            },
        )
        if not reply.is_success:
            raise OAuthTransportError(
                f"GitHub OAuth code exchange returned HTTP {reply.status_code}."
            )
        tokens = oauth_data(reply, "code exchange")
        if not isinstance(tokens, dict):
            raise OAuthTransportError(
                "GitHub OAuth code exchange returned an invalid object."
            )
        token = tokens.get("access_token")
        if not token:
            return None
        if not isinstance(token, str) or any(
            not 33 <= ord(character) <= 126 for character in token
        ):
            raise OAuthTransportError(
                "GitHub OAuth code exchange returned an invalid access token."
            )
        profile = await self._http.get(self._user, token, operation="profile lookup")
        if not isinstance(profile, dict):
            raise OAuthTransportError(
                "GitHub OAuth profile returned an invalid object."
            )
        identity = profile.get("id")
        if not (type(identity) is int and 0 < identity < 2**53) and not (
            isinstance(identity, str) and identity.strip()
        ):
            raise OAuthTransportError("GitHub OAuth profile has no valid user ID.")
        login = profile.get("login")
        result: OAuthProfile = {
            "username": f"{login or identity}@github",
            "oauthServer": self.server_name,
            "oauthId": str(identity),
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
        except OAuthTransportError as error:
            _logger.warning(
                "GitHub OAuth email lookup failed (%s).", type(error).__name__
            )
            return None
        if not isinstance(entries, list):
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

    async def close(self) -> None:
        await self._http.close()
