"""Document text provider contract and app-scoped extraction."""

from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "document-text"


class DocumentTextInput(TypedDict):
    data: bytes
    password: NotRequired[str]


class DocumentTextOptions(TypedDict, total=False):
    maxPages: int
    includePages: bool


class DocumentTextPage(TypedDict):
    pageNumber: int
    text: str


class DocumentTextInfo(TypedDict, total=False):
    title: str
    author: str
    subject: str
    creator: str
    producer: str


class DocumentTextResult(TypedDict):
    text: str
    pages: list[DocumentTextPage]
    pageCount: int
    truncated: bool
    pagesOmitted: int
    info: NotRequired[DocumentTextInfo]


@runtime_checkable
class DocumentTextProvider(Protocol):
    async def extract(
        self,
        data: DocumentTextInput,
        options: DocumentTextOptions | None = None,
    ) -> DocumentTextResult: ...


class DocumentText:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: DocumentTextProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> DocumentTextProvider:
        value = self.bonds.get(BOND_TYPE)
        if value is None:
            raise LookupError("Bond a document text provider first")
        if not isinstance(value, DocumentTextProvider):
            raise TypeError(
                "The document-text bond must implement DocumentTextProvider"
            )
        return value

    async def extract(
        self,
        data: DocumentTextInput,
        options: DocumentTextOptions | None = None,
    ) -> DocumentTextResult:
        return await self.get_provider().extract(data, options)
