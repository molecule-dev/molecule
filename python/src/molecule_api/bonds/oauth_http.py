"""Keep OAuth HTTP diagnostics free of credentials, codes, and exchange bodies."""

from collections.abc import Mapping
from urllib.parse import urlencode

import httpx

from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.oauth import OAuthConfigurationError, OAuthTransportError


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
        raise OAuthTransportError(f"OAuth {operation} returned invalid JSON.") from None


class OAuthHttp:
    def __init__(self, timeout: float = 15) -> None:
        self._http = PrivateEndpoint(timeout)

    async def exchange(
        self, url: str, fields: Mapping[str, str | None]
    ) -> httpx.Response:
        body = urlencode(
            {name: value for name, value in fields.items() if value}
        ).encode()
        try:
            return await self._http.post(
                url,
                body,
                {
                    "Accept": "application/json",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
            )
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
