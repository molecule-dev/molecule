"""App-scoped web search and result contracts."""

from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "web-search"
MAX_QUERY_CHARS = 400
MAX_COUNT = 20


class WebSearchResultItem(TypedDict):
    title: str
    url: str
    description: NotRequired[str]


class WebSearchResult(TypedDict):
    query: str
    results: list[WebSearchResultItem]


class WebSearchOptions(TypedDict, total=False):
    count: int
    country: str
    searchLang: str


class WebSearchConfig(WebSearchOptions):
    pass


@runtime_checkable
class WebSearchProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def search(
        self, query: str, options: WebSearchOptions | None = None
    ) -> WebSearchResult: ...


class WebSearch:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: WebSearchProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> WebSearchProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, WebSearchProvider):
            raise TypeError("The web-search bond must implement WebSearchProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def search(
        self, query: str, options: WebSearchOptions | None = None
    ) -> WebSearchResult:
        return await self.get_provider().search(query, options)
