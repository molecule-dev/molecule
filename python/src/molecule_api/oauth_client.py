"""App-scoped OAuth 2.0 client contracts for external resource APIs."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "oauth-client"
type OAuthGrantType = Literal[
    "authorization_code", "client_credentials", "refresh_token"
]
type OAuthResponseType = Literal["code", "token"]
type HttpMethod = Literal["GET", "POST", "PUT", "PATCH", "DELETE"]


@dataclass(frozen=True)
class OAuthClientConfig:
    timeout_ms: float = 10_000
    user_agent: str = "molecule-oauth-client/1.0"


@dataclass(frozen=True)
class OAuthConfig:
    id: str
    client_id: str
    client_secret: str = field(repr=False)
    authorization_url: str = field(repr=False)
    token_url: str = field(repr=False)
    redirect_uri: str
    revocation_url: str | None = field(default=None, repr=False)
    scopes: Sequence[str] = ()
    scope_delimiter: str = " "


@dataclass(frozen=True)
class OAuthTokens:
    access_token: str = field(repr=False)
    token_type: str = "Bearer"
    refresh_token: str | None = field(default=None, repr=False)
    expires_in: float | None = None
    expires_at: str | None = None
    scope: str | None = None


@dataclass(frozen=True)
class AuthorizationUrlOptions:
    state: str | None = field(default=None, repr=False)
    code_challenge: str | None = None
    code_challenge_method: Literal["S256", "plain"] = "S256"
    additional_params: Mapping[str, str] = field(default_factory=dict, repr=False)


@dataclass(frozen=True)
class TokenExchangeOptions:
    code_verifier: str | None = field(default=None, repr=False)
    additional_params: Mapping[str, str] = field(default_factory=dict, repr=False)


@dataclass(frozen=True)
class RequestOptions:
    method: HttpMethod = "GET"
    headers: Mapping[str, str] = field(default_factory=dict, repr=False)
    body: object | None = field(default=None, repr=False)
    content_type: str = "application/json"


@runtime_checkable
class OAuthClientProvider(Protocol):
    def get_authorization_url(
        self, config: OAuthConfig, options: AuthorizationUrlOptions | None = None
    ) -> str: ...
    async def get_token(
        self,
        config: OAuthConfig,
        code: str,
        options: TokenExchangeOptions | None = None,
    ) -> OAuthTokens: ...
    async def refresh_token(
        self, config: OAuthConfig, refresh_token: str
    ) -> OAuthTokens: ...
    async def request(
        self, tokens: OAuthTokens, url: str, options: RequestOptions | None = None
    ) -> object: ...
    async def revoke_token(self, config: OAuthConfig, token: str) -> None: ...


class OAuthClients:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: OAuthClientProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> OAuthClientProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, OAuthClientProvider):
            raise TypeError("The OAuth client bond must implement OAuthClientProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_authorization_url(
        self, config: OAuthConfig, options: AuthorizationUrlOptions | None = None
    ) -> str:
        return self.get_provider().get_authorization_url(config, options)

    async def get_token(
        self,
        config: OAuthConfig,
        code: str,
        options: TokenExchangeOptions | None = None,
    ) -> OAuthTokens:
        return await self.get_provider().get_token(config, code, options)

    async def refresh_token(
        self, config: OAuthConfig, refresh_token: str
    ) -> OAuthTokens:
        return await self.get_provider().refresh_token(config, refresh_token)

    async def request(
        self, tokens: OAuthTokens, url: str, options: RequestOptions | None = None
    ) -> object:
        return await self.get_provider().request(tokens, url, options)

    async def revoke_token(self, config: OAuthConfig, token: str) -> None:
        await self.get_provider().revoke_token(config, token)
