"""App-scoped OCR provider and recognition types."""

from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry


class OcrInput(TypedDict):
    data: bytes
    mimeType: str


class OcrOptions(TypedDict, total=False):
    language: str


type OcrConfig = OcrOptions


class OcrPage(TypedDict):
    pageNumber: int
    text: str
    confidence: NotRequired[float]


class OcrResult(TypedDict):
    text: str
    pages: list[OcrPage]


@runtime_checkable
class OcrProvider(Protocol):
    @property
    def name(self) -> str: ...

    async def recognize(
        self,
        data: OcrInput,
        options: OcrOptions | None = None,
    ) -> OcrResult: ...


class OCR:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: OcrProvider) -> None:
        self.bonds.bond("ocr", provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded("ocr")

    def get_provider(self) -> OcrProvider | None:
        provider = self.bonds.get("ocr")
        if provider is None or isinstance(provider, OcrProvider):
            return provider
        raise TypeError("The ocr bond must implement OcrProvider")

    def require_provider(self) -> OcrProvider:
        provider = self.get_provider()
        if provider is None:
            raise LookupError("Bond an OCR provider before recognizing an image")
        return provider

    async def recognize(
        self, data: OcrInput, options: OcrOptions | None = None
    ) -> OcrResult:
        return await self.require_provider().recognize(data, options)


def single_page(text: str, confidence: float | None = None) -> OcrResult:
    page: OcrPage = {"pageNumber": 1, "text": text}
    if confidence is not None:
        page["confidence"] = confidence
    return {"text": text, "pages": [page]}
