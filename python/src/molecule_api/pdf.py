"""Application-scoped PDF generation and manipulation provider contract."""

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type PageFormat = Literal["A3", "A4", "A5", "Letter", "Legal", "Tabloid"]
_BOND = "pdf"


class Margin(TypedDict, total=False):
    top: str
    right: str
    bottom: str
    left: str


class PDFOptions(TypedDict, total=False):
    format: PageFormat
    landscape: bool
    margin: Margin
    headerTemplate: str
    footerTemplate: str
    printBackground: bool
    width: str
    height: str
    pageRanges: str
    scale: float


class WatermarkOptions(TypedDict, total=False):
    fontSize: float
    color: str
    rotation: float
    opacity: float


class RenderOptions(TypedDict, total=False):
    format: Literal["png", "jpeg"]
    dpi: float
    pages: Sequence[int]
    quality: int


class PDFMetadata(TypedDict, total=False):
    pageCount: int
    title: str
    author: str
    subject: str
    creator: str
    creationDate: datetime
    modificationDate: datetime


@runtime_checkable
class PDFProvider(Protocol):
    async def from_html(
        self, html: str, options: PDFOptions | None = None
    ) -> bytes: ...
    async def from_template(
        self,
        template: str,
        data: Mapping[str, object],
        options: PDFOptions | None = None,
    ) -> bytes: ...
    async def merge(self, pdfs: Sequence[bytes]) -> bytes: ...
    async def add_watermark(
        self, pdf: bytes, text: str, options: WatermarkOptions | None = None
    ) -> bytes: ...
    async def get_page_count(self, pdf: bytes) -> int: ...


class PDFs:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: PDFProvider) -> None:
        self._bonds.bond(_BOND, provider)

    def get_provider(self) -> PDFProvider:
        try:
            provider: object = self._bonds.require(_BOND)
        except LookupError as error:
            raise LookupError(
                "PDF provider not configured. Register one first."
            ) from error
        if not isinstance(provider, PDFProvider):
            raise TypeError("The PDF bond must implement PDFProvider.")
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)

    async def from_html(self, html: str, options: PDFOptions | None = None) -> bytes:
        return await self.get_provider().from_html(html, options)

    async def from_template(
        self,
        template: str,
        data: Mapping[str, object],
        options: PDFOptions | None = None,
    ) -> bytes:
        return await self.get_provider().from_template(template, data, options)

    async def merge(self, pdfs: Sequence[bytes]) -> bytes:
        return await self.get_provider().merge(pdfs)

    async def add_watermark(
        self, pdf: bytes, text: str, options: WatermarkOptions | None = None
    ) -> bytes:
        return await self.get_provider().add_watermark(pdf, text, options)

    async def get_page_count(self, pdf: bytes) -> int:
        return await self.get_provider().get_page_count(pdf)

    async def get_metadata(self, pdf: bytes) -> PDFMetadata:
        method = getattr(self.get_provider(), "get_metadata", None)
        if not callable(method):
            raise NotImplementedError(
                "The bonded PDF provider does not support metadata extraction."
            )
        return await method(pdf)

    async def to_images(
        self, pdf: bytes, options: RenderOptions | None = None
    ) -> list[bytes]:
        method = getattr(self.get_provider(), "to_images", None)
        if not callable(method):
            raise NotImplementedError(
                "The bonded PDF provider does not support image rendering."
            )
        return await method(pdf, options)
