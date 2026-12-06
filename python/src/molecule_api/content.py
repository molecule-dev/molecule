"""Content records and the application-scoped content provider contract."""

from collections.abc import Sequence
from os import PathLike
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "content"


class ContentRecord(TypedDict):
    slug: str
    path: str
    frontMatter: dict[str, object]
    body: str
    draft: bool
    date: NotRequired[str]
    title: NotRequired[str]


class ContentReadOptions(TypedDict, total=False):
    includeDrafts: bool
    requiredFields: Sequence[str]


class ContentSource(TypedDict):
    source: str
    path: str


class ContentValidationError(ValueError):
    """Malformed front matter, metadata, or a duplicate identifier."""

    code = "CONTENT_VALIDATION"

    def __init__(self, path: str, reason: str, line: int | None = None) -> None:
        super().__init__(f"{path}:{line}: {reason}" if line else f"{path}: {reason}")
        self.path = path
        self.reason = reason
        self.line = line


def is_content_validation_error(error: object) -> bool:
    """Recognize the common validation error shape across content providers."""
    return getattr(error, "code", None) == "CONTENT_VALIDATION" and isinstance(
        getattr(error, "path", None), str
    )


@runtime_checkable
class ContentProvider(Protocol):
    @property
    def name(self) -> str: ...
    def parse(
        self, item: ContentSource, options: ContentReadOptions | None = None
    ) -> ContentRecord: ...
    async def read_directory(
        self, directory: str | PathLike[str], options: ContentReadOptions | None = None
    ) -> list[ContentRecord]: ...


class Content:
    """Dispatch content reads through the active provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ContentProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> ContentProvider:
        return self.bonds.require(BOND_TYPE, as_type=ContentProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def parse_content(
        self, item: ContentSource, options: ContentReadOptions | None = None
    ) -> ContentRecord:
        return self.get_provider().parse(item, options)

    async def read_content_directory(
        self, directory: str | PathLike[str], options: ContentReadOptions | None = None
    ) -> list[ContentRecord]:
        return await self.get_provider().read_directory(directory, options)
