"""App-local Git host registry and normalized repository contracts."""

from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

_BOND = "git-provider"


class GitRepository(TypedDict):
    fullName: str
    url: str
    private: bool | None
    defaultBranch: str | None
    sizeKb: int | float | None
    updatedAt: str | None
    description: str | None


class GitProviderOAuth(TypedDict):
    authorizeUrl: str
    tokenUrl: str
    scope: str


class OAuthAuth(GitProviderOAuth):
    kind: Literal["oauth"]


class PATAuth(TypedDict):
    kind: Literal["pat"]
    tokensUrl: NotRequired[str]


type GitProviderAuth = OAuthAuth | PATAuth


class ListRepositoriesInput(TypedDict):
    host: str
    token: str
    page: int
    perPage: int


class GetRepositoryInput(TypedDict):
    host: str
    token: str | None
    path: str


@runtime_checkable
class GitProvider(Protocol):
    @property
    def id(self) -> str: ...

    @property
    def label(self) -> str: ...

    @property
    def default_host(self) -> str: ...

    @property
    def auth(self) -> GitProviderAuth: ...

    @property
    def basic_auth_username(self) -> str | None: ...

    def api_base_for_host(self, host: str) -> str: ...

    def api_headers(self, token: str | None) -> dict[str, str]: ...

    async def list_repositories(
        self, request: ListRepositoriesInput
    ) -> list[GitRepository]: ...

    async def get_repository(
        self, request: GetRepositoryInput
    ) -> GitRepository | None: ...


class GitProviders:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def register_git_provider(self, provider: GitProvider) -> None:
        self._bonds.bond(_BOND, provider.id, provider)

    def get_git_provider(self, id: str) -> GitProvider | None:
        provider = self._bonds.get(_BOND, id)
        return provider if isinstance(provider, GitProvider) else None

    def require_git_provider(self, id: str) -> GitProvider:
        provider = self.get_git_provider(id)
        if provider is None:
            wired = ", ".join(sorted(self._bonds.get_all(_BOND)))
            hint = f"Wired: {wired}." if wired else "Register a Git provider first."
            raise LookupError(f'No git provider is wired for "{id}". {hint}')
        return provider

    def list_git_providers(self) -> list[GitProvider]:
        return sorted(
            (
                provider
                for provider in self._bonds.get_all(_BOND).values()
                if isinstance(provider, GitProvider)
            ),
            key=lambda provider: provider.id,
        )

    def has_git_provider(self, id: str) -> bool:
        return self.get_git_provider(id) is not None

    def clear_git_providers(self) -> None:
        self._bonds.unbond_all(_BOND)
