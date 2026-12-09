"""Provider-agnostic verification of externally issued user tokens."""

from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

_BOND = "external-auth"


class ExternalAuthUser(TypedDict):
    userId: str
    email: NotRequired[str]


@runtime_checkable
class ExternalAuthProvider(Protocol):
    async def verify_user_token(self, token: str) -> ExternalAuthUser | None: ...


class ExternalAuth:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: ExternalAuthProvider) -> None:
        self._bonds.bond(_BOND, provider)

    def get_provider(self) -> ExternalAuthProvider:
        provider: object = self._bonds.require(_BOND)
        if not isinstance(provider, ExternalAuthProvider):
            raise TypeError(
                "The external-auth bond must implement ExternalAuthProvider."
            )
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)

    async def verify_user_token(self, token: str) -> ExternalAuthUser | None:
        if not self.has_provider():
            raise LookupError(
                "No external-auth provider bonded. Register an external-auth provider at startup."
            )
        return await self.get_provider().verify_user_token(token)
