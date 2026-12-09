"""Keep OAuth HTTP diagnostics free of credentials, codes, and exchange bodies."""

import logging
import os
from base64 import b64encode
from collections.abc import Mapping
from typing import cast
from urllib.parse import urlencode

import httpx

from molecule_api.analytics import Analytics
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.oauth import (
    OAuthAuthorizeParams,
    OAuthConfigurationError,
    OAuthProfile,
    OAuthTransportError,
)

_logger = logging.getLogger(__name__)


class OAuthResponseError(OAuthTransportError):
    """An OAuth endpoint returned a malformed successful response."""


def authorize_url(url: str, params: Mapping[str, str | None]) -> str:
    try:
        endpoint = httpx.URL(url)
        if (
            endpoint.scheme not in {"http", "https"}
            or not endpoint.host
            or endpoint.userinfo
        ):
            raise OAuthConfigurationError(
                "The configured authorization URL must use HTTP or HTTPS."
            )
        return str(
            endpoint.copy_merge_params(
                {name: value for name, value in params.items() if value}
            )
        )
    except httpx.InvalidURL:
        raise OAuthConfigurationError(
            "The configured authorization URL is invalid."
        ) from None


def oauth_data(reply: httpx.Response, operation: str) -> object:
    try:
        return reply.json()
    except ValueError:
        raise OAuthResponseError(f"OAuth {operation} returned invalid JSON.") from None


class OAuthHttp:
    def __init__(self, timeout: float = 15) -> None:
        self._http = PrivateEndpoint(timeout)

    async def exchange(
        self,
        url: str,
        fields: Mapping[str, str | None],
        *,
        authorization: str | None = None,
    ) -> httpx.Response:
        body = urlencode(
            {name: value for name, value in fields.items() if value}
        ).encode()
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        }
        if authorization:
            headers["Authorization"] = authorization
        try:
            return await self._http.post(url, body, headers)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise OAuthTransportError(
                f"OAuth code exchange failed ({type(error).__name__})."
            ) from None

    async def get(self, url: str, token: str, *, operation: str) -> object:
        try:
            reply = await self._http.get(
                url, {"Accept": "application/json", "Authorization": f"Bearer {token}"}
            )
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise OAuthTransportError(
                f"OAuth {operation} failed ({type(error).__name__})."
            ) from None
        if not reply.is_success:
            raise OAuthTransportError(
                f"OAuth {operation} returned HTTP {reply.status_code}."
            )
        return oauth_data(reply, operation)

    async def close(self) -> None:
        await self._http.close()


class ProfileOAuth:
    """Share the authorization-code request and Bearer profile lookup."""

    environment_prefix: str
    endpoints: tuple[str, str, str]
    scope: str
    response_type: str | None = "code"
    response_mode: str | None = None
    code_grant_type: str | None = "authorization_code"
    supports_pkce = True
    reject_invalid_grant = True
    basic_client_auth = False
    require_access_token = False

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        authorize_endpoint: str | None = None,
        token_endpoint: str | None = None,
        user_endpoint: str | None = None,
        timeout: float = 15,
    ) -> None:
        prefix = self.environment_prefix
        self._client_id = (
            os.environ.get(f"{prefix}_CLIENT_ID") if client_id is None else client_id
        )
        self._secret = (
            os.environ.get(f"{prefix}_CLIENT_SECRET")
            if client_secret is None
            else client_secret
        )
        self._authorize = (
            authorize_endpoint
            or os.environ.get(f"{prefix}_AUTHORIZE_URL")
            or self.endpoints[0]
        )
        self._tokens = (
            token_endpoint or os.environ.get(f"{prefix}_TOKEN_URL") or self.endpoints[1]
        )
        self._user = (
            user_endpoint or os.environ.get(f"{prefix}_USER_URL") or self.endpoints[2]
        )
        self._http = OAuthHttp(timeout)

    def get_authorize_url(self, params: OAuthAuthorizeParams) -> str | None:
        if not self._client_id:
            return None
        if not isinstance(params.state, str) or not params.state.strip():
            raise ValueError("OAuth state is required.")
        challenge = params.code_challenge if self.supports_pkce else None
        return authorize_url(
            self._authorize,
            {
                "client_id": self._client_id,
                "redirect_uri": params.redirect_uri,
                "state": params.state,
                "scope": self.scope,
                "response_type": self.response_type,
                "response_mode": self.response_mode,
                "code_challenge": challenge,
                "code_challenge_method": params.code_challenge_method
                if challenge
                else None,
            },
        )

    async def _read_profile(
        self, code: str, verifier: str | None, redirect_uri: str | None
    ) -> tuple[str, dict[str, object]] | None:
        tokens = await self._exchange_code(code, verifier, redirect_uri)
        if tokens is None:
            return None
        token = cast(str, tokens["access_token"])
        return token, await self._request_profile(token)

    async def _request_profile(self, token: str) -> dict[str, object]:
        profile = await self._http.get(
            self._profile_url(), token, operation="profile lookup"
        )
        if not isinstance(profile, dict):
            raise OAuthResponseError("OAuth profile returned an invalid object.")
        return profile

    async def _exchange_code(
        self, code: str, verifier: str | None, redirect_uri: str | None
    ) -> dict[str, object] | None:
        return await self._request_tokens(
            {
                "code": code,
                "code_verifier": verifier if self.supports_pkce else None,
                "grant_type": self.code_grant_type,
                "redirect_uri": redirect_uri or os.environ.get("APP_ORIGIN"),
            },
            code_grant=True,
        )

    async def _request_tokens(
        self, grant: Mapping[str, str | None], *, code_grant: bool
    ) -> dict[str, object] | None:
        if not self._client_id or not self._secret:
            raise OAuthConfigurationError(
                "The OAuth client ID and secret are required."
            )
        authorization = None
        if self.basic_client_auth:
            credential = b64encode(f"{self._client_id}:{self._secret}".encode()).decode(
                "ascii"
            )
            authorization = f"Basic {credential}"
        reply = await self._http.exchange(
            self._tokens,
            {
                "client_id": self._client_id,
                "client_secret": None if authorization else self._secret,
                **grant,
            },
            authorization=authorization,
        )
        if not reply.is_success:
            if code_grant and self.reject_invalid_grant and reply.status_code == 400:
                result = oauth_data(reply, "code exchange")
                if isinstance(result, dict) and self._code_rejected(result):
                    self._rejected_grant()
                    return None
            raise OAuthTransportError(
                f"OAuth code exchange returned HTTP {reply.status_code}."
            )
        data = oauth_data(reply, "code exchange")
        if not isinstance(data, dict):
            raise OAuthResponseError("OAuth code exchange returned an invalid object.")
        token = data.get("access_token")
        if self._access_token_missing(token):
            if self.require_access_token or not code_grant:
                raise OAuthResponseError(
                    "OAuth code exchange omitted the access token."
                )
            self._missing_access_token(data)
            return None
        if not isinstance(token, str) or any(
            not 33 <= ord(character) <= 126 for character in token
        ):
            raise OAuthResponseError(
                "OAuth code exchange returned an invalid access token."
            )
        return data

    def _access_token_missing(self, token: object) -> bool:
        return not token

    def _missing_access_token(self, data: Mapping[str, object]) -> None:
        pass

    def _rejected_grant(self) -> None:
        pass

    def _code_rejected(self, data: Mapping[str, object]) -> bool:
        return data.get("error") == "invalid_grant"

    def _profile_url(self) -> str:
        return self._user

    async def close(self) -> None:
        await self._http.close()


class TrackedProfileOAuth(ProfileOAuth):
    """Normalize bearer profiles and report credential-free bond failures."""

    server_name: str
    tokenless_invalid_grant_is_rejection = True

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        authorize_endpoint: str | None = None,
        token_endpoint: str | None = None,
        user_endpoint: str | None = None,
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
        self._analytics = analytics

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._analytics is None:
            self._analytics = analytics

    def _failure(self, operation: str, name: str) -> None:
        if self._analytics is not None:
            self._analytics.track_bond_failure(
                f"oauth-{self.server_name}", operation, error_name=name
            )

    def _access_token_missing(self, token: object) -> bool:
        # Match the provider's JSON scalar check and reject arrays and objects.
        return token is None or token is False or token == 0 or token == ""

    def _missing_access_token(self, data: Mapping[str, object]) -> None:
        failure = (
            "OAuthGrantRejected"
            if self.tokenless_invalid_grant_is_rejection
            and data.get("error") == "invalid_grant"
            else "OAuthResponseError"
        )
        self._failure("exchangeCodeForTokens", failure)
        _logger.warning("%s OAuth token response had no access token.", self.server_name)

    def _rejected_grant(self) -> None:
        self._failure("exchangeCodeForTokens", "OAuthGrantRejected")
        _logger.warning("%s OAuth code exchange rejected.", self.server_name)

    def _normalize_profile(self, profile: Mapping[str, object]) -> OAuthProfile:
        raise NotImplementedError

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None:
        operation = "exchangeCodeForTokens"
        try:
            tokens = await self._exchange_code(code, code_verifier, redirect_uri)
            if tokens is None:
                return None
            operation = "getUserInfo"
            token = cast(str, tokens["access_token"])
            return self._normalize_profile(await self._request_profile(token))
        except (OAuthConfigurationError, OAuthTransportError) as error:
            failure = type(error).__name__
            self._failure(operation, failure)
            _logger.error(
                "%s OAuth %s failed (%s).", self.server_name, operation, failure
            )
            raise


def numeric_or_text_id(value: object, vendor: str) -> str:
    if isinstance(value, str) and value.strip():
        return value
    if (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and 0 < value < 2**53
        and value == int(value)
    ):
        return str(int(value))
    raise OAuthResponseError(f"{vendor} profile has no valid user ID.")
