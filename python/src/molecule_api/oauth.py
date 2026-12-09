"""OAuth code verification and per-provider authorization URL contracts."""

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal, Protocol, Required, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "oauth"


class OAuthTransportError(RuntimeError):
    pass


class OAuthConfigurationError(RuntimeError):
    pass


class OAuthProfile(TypedDict, total=False):
    username: Required[str]
    name: str
    bio: str
    avatar: str
    email: str
    emailVerified: bool
    oauthServer: Required[str]
    oauthId: Required[str]
    oauthData: Required[Mapping[str, object]]


@dataclass(frozen=True)
class OAuthAuthorizeParams:
    state: str
    redirect_uri: str | None = None
    code_challenge: str | None = None
    code_challenge_method: Literal["S256", "plain"] = "S256"


@runtime_checkable
class OAuthProvider(Protocol):
    server_name: str

    async def verify(
        self,
        code: str,
        code_verifier: str | None = None,
        redirect_uri: str | None = None,
    ) -> OAuthProfile | None: ...


class OAuth:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: OAuthProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider.server_name, provider)

    def get_provider(self, name: str) -> OAuthProvider | None:
        provider = self.bonds.get(BOND_TYPE, name)
        return provider if isinstance(provider, OAuthProvider) else None

    def has_providers(self) -> bool:
        return bool(self.bonds.get_all(BOND_TYPE))
