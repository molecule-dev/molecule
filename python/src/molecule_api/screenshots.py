"""Application-scoped screenshot capture contract."""

from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

type ScreenshotFormat = Literal["png", "jpeg"]
_BOND = "screenshots"


class CaptureSource(TypedDict, total=False):
    url: str
    html: str


class ScreenshotOptions(TypedDict, total=False):
    width: int
    height: int
    fullPage: bool
    format: ScreenshotFormat
    quality: int
    scale: float
    delayMs: int


@runtime_checkable
class ScreenshotProvider(Protocol):
    async def capture(
        self, source: CaptureSource, options: ScreenshotOptions | None = None
    ) -> bytes: ...


class Screenshots:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: ScreenshotProvider) -> None:
        self._bonds.bond(_BOND, provider)

    def get_provider(self) -> ScreenshotProvider:
        try:
            provider: object = self._bonds.require(_BOND)
        except LookupError as error:
            raise LookupError(
                "Screenshot provider not configured. Register one first."
            ) from error
        if not isinstance(provider, ScreenshotProvider):
            raise TypeError("The screenshots bond must implement ScreenshotProvider.")
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND)

    async def capture(
        self, source: CaptureSource, options: ScreenshotOptions | None = None
    ) -> bytes:
        return await self.get_provider().capture(source, options)
