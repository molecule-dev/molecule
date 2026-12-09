"""Standard OAuth 2.0 authorization-code and token operations over HTTP."""

from base64 import b64encode
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from math import isfinite
from time import time
from typing import Literal
from urllib.parse import parse_qsl, quote, urlencode

import httpx

from molecule_api.bonds.oauth_http import authorize_url, oauth_data
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.oauth import OAuthConfigurationError, OAuthTransportError
from molecule_api.oauth_client import (
    AuthorizationUrlOptions,
    OAuthConfig,
    OAuthTokens,
    RequestOptions,
    TokenExchangeOptions,
)


def _optional_text(data: Mapping[str, object], key: str) -> str | None:
    value = data.get(key)
    return value if isinstance(value, str) and value else None


class GenericOAuthClient:
    def __init__(
        self,
        *,
        timeout_ms: float = 10_000,
        user_agent: str = "molecule-oauth-client/1.0",
        client_auth_method: Literal["body", "header"] = "body",
        clock: Callable[[], float] = time,
    ) -> None:
        if not isfinite(timeout_ms) or timeout_ms <= 0:
            raise ValueError("OAuth timeout must be positive and finite")
        if client_auth_method not in {"body", "header"}:
            raise ValueError("OAuth client authentication must use body or header")
        self._http = PrivateEndpoint(timeout_ms / 1000)
        self._user_agent = user_agent
        self._client_auth_method = client_auth_method
        self._clock = clock

    def get_authorization_url(
        self, config: OAuthConfig, options: AuthorizationUrlOptions | None = None
    ) -> str:
        options = options or AuthorizationUrlOptions()
        fields = {
            "client_id": config.client_id,
            "redirect_uri": config.redirect_uri,
            "response_type": "code",
            "scope": config.scope_delimiter.join(config.scopes),
            "state": options.state,
            "code_challenge": options.code_challenge,
            "code_challenge_method": options.code_challenge_method
            if options.code_challenge
            else None,
        }
        endpoint = authorize_url(config.authorization_url, fields)
        return (
            str(httpx.URL(endpoint).copy_merge_params(options.additional_params))
            if options.additional_params
            else endpoint
        )

    async def _send(
        self,
        operation: str,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: bytes | None,
        *,
        read_body: bool = True,
    ) -> httpx.Response:
        try:
            if httpx.URL(url).userinfo:
                raise httpx.InvalidURL("Endpoint user info is not supported")
            response = await self._http.request(
                method, url, body, headers, read_body=read_body
            )
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise OAuthTransportError(
                f"OAuth {operation} failed ({type(error).__name__})."
            ) from None
        if not response.is_success:
            raise OAuthTransportError(
                f"OAuth {operation} returned HTTP {response.status_code}."
            )
        return response

    async def _post(
        self,
        operation: str,
        url: str,
        config: OAuthConfig,
        fields: Mapping[str, str],
        *,
        extra: Mapping[str, str] | None = None,
        read_body: bool = True,
    ) -> httpx.Response:
        data = dict(fields)
        headers = {
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": self._user_agent,
        }
        if self._client_auth_method == "body":
            data.update(client_id=config.client_id, client_secret=config.client_secret)
        else:
            basic = b64encode(
                f"{config.client_id}:{config.client_secret}".encode()
            ).decode("ascii")
            headers["Authorization"] = f"Basic {basic}"
        if extra:
            data.update(extra)
        encoded = urlencode(data, quote_via=quote, safe="-_.!~*'()").encode()
        return await self._send(
            operation, "POST", url, headers, encoded, read_body=read_body
        )

    def _tokens(self, response: httpx.Response) -> OAuthTokens:
        data = (
            oauth_data(response, "token exchange")
            if "application/json" in response.headers.get("content-type", "").lower()
            else dict(parse_qsl(response.text, keep_blank_values=True))
        )
        if not isinstance(data, Mapping) or data.get("error"):
            raise OAuthTransportError("OAuth token response reported an error.")
        access_token = _optional_text(data, "access_token")
        if not access_token:
            raise OAuthTransportError("OAuth token response is missing access_token.")
        expires_at = None
        expires_in = None
        if (
            isinstance(value := data.get("expires_in"), (str, int, float))
            and value != ""
        ):
            try:
                expires_in = float(value)
                if not isfinite(expires_in) or expires_in < 0:
                    raise ValueError
                expires_at = (
                    datetime.fromtimestamp(self._clock() + expires_in, UTC)
                    .isoformat(timespec="milliseconds")
                    .replace("+00:00", "Z")
                )
            except (ValueError, OverflowError, OSError):
                raise OAuthTransportError(
                    "OAuth token response has invalid expiration."
                ) from None
        return OAuthTokens(
            access_token=access_token,
            token_type=_optional_text(data, "token_type") or "Bearer",
            refresh_token=_optional_text(data, "refresh_token"),
            expires_in=expires_in,
            expires_at=expires_at,
            scope=_optional_text(data, "scope"),
        )

    async def get_token(
        self,
        config: OAuthConfig,
        code: str,
        options: TokenExchangeOptions | None = None,
    ) -> OAuthTokens:
        options = options or TokenExchangeOptions()
        fields = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": config.redirect_uri,
        }
        if options.code_verifier:
            fields["code_verifier"] = options.code_verifier
        response = await self._post(
            "token exchange",
            config.token_url,
            config,
            fields,
            extra=options.additional_params,
        )
        return self._tokens(response)

    async def refresh_token(
        self, config: OAuthConfig, refresh_token: str
    ) -> OAuthTokens:
        response = await self._post(
            "refresh",
            config.token_url,
            config,
            {"grant_type": "refresh_token", "refresh_token": refresh_token},
        )
        return self._tokens(response)

    async def request(
        self, tokens: OAuthTokens, url: str, options: RequestOptions | None = None
    ) -> object:
        options = options or RequestOptions()
        try:
            headers = httpx.Headers(
                {
                    "Authorization": f"{tokens.token_type} {tokens.access_token}",
                    "User-Agent": self._user_agent,
                }
            )
            headers.update(options.headers)
            if options.body is not None:
                headers["Content-Type"] = options.content_type
        except (ValueError, TypeError):
            raise OAuthTransportError(
                "OAuth resource request headers are invalid."
            ) from None
        body = None
        if options.body is not None:
            if options.method == "GET":
                raise OAuthTransportError(
                    "OAuth GET resource requests do not accept a body."
                )
            try:
                body = (
                    options.body.encode()
                    if isinstance(options.body, str)
                    else encode_payload(options.body)
                )
            except (ValueError, TypeError, RecursionError):
                raise OAuthTransportError(
                    "OAuth resource request body could not be encoded."
                ) from None
        response = await self._send(
            "resource request", options.method, url, headers, body
        )
        if "application/json" in response.headers.get("content-type", "").lower():
            return oauth_data(response, "resource request")
        return response.text

    async def revoke_token(self, config: OAuthConfig, token: str) -> None:
        if not config.revocation_url:
            raise OAuthConfigurationError(
                "OAuth token revocation URL is not configured."
            )
        await self._post(
            "revocation",
            config.revocation_url,
            config,
            {"token": token},
            read_body=False,
        )

    async def close(self) -> None:
        await self._http.close()
