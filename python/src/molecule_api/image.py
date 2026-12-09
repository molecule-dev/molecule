"""Application-scoped image transformation provider contract."""

from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

ImageFormat = Literal["jpeg", "png", "webp", "avif", "gif", "tiff"]
ResizeFit = Literal["cover", "contain", "fill", "inside", "outside"]


class ResizeOptions(TypedDict, total=False):
    width: int
    height: int
    fit: ResizeFit
    background: str
    withoutEnlargement: bool


class CropOptions(TypedDict):
    left: int
    top: int
    width: int
    height: int


class OptimizeOptions(TypedDict, total=False):
    format: ImageFormat
    quality: int
    stripMetadata: bool
    progressive: bool


class RotateOptions(TypedDict):
    angle: float
    background: NotRequired[str]


class ImageMetadata(TypedDict):
    width: int
    height: int
    format: str
    size: int
    hasAlpha: bool
    channels: NotRequired[int]
    density: NotRequired[int]
    orientation: NotRequired[int]


@runtime_checkable
class ImageProvider(Protocol):
    async def resize(self, data: bytes, options: ResizeOptions) -> bytes: ...
    async def crop(self, data: bytes, options: CropOptions) -> bytes: ...
    async def convert(
        self, data: bytes, format: ImageFormat, quality: int | None = None
    ) -> bytes: ...
    async def thumbnail(self, data: bytes, size: int) -> bytes: ...
    async def optimize(
        self, data: bytes, options: OptimizeOptions | None = None
    ) -> bytes: ...
    async def get_metadata(self, data: bytes) -> ImageMetadata: ...


class Image:
    """Accessor for the image provider on one application registry."""

    def __init__(self, registry: BondRegistry) -> None:
        self._registry = registry

    def set_provider(self, provider: ImageProvider) -> None:
        self._registry.bond("image", provider)

    def get_provider(self) -> ImageProvider:
        try:
            provider: object = self._registry.require("image")
        except LookupError as error:
            raise LookupError(
                "Image provider not configured. Call set_provider() first."
            ) from error
        if not isinstance(provider, ImageProvider):
            raise TypeError(
                "The image bond must implement the image provider contract."
            )
        return provider

    def has_provider(self) -> bool:
        return self._registry.is_bonded("image")

    async def resize(self, data: bytes, options: ResizeOptions) -> bytes:
        return await self.get_provider().resize(data, options)

    async def crop(self, data: bytes, options: CropOptions) -> bytes:
        return await self.get_provider().crop(data, options)

    async def convert(
        self, data: bytes, format: ImageFormat, quality: int | None = None
    ) -> bytes:
        return await self.get_provider().convert(data, format, quality)

    async def thumbnail(self, data: bytes, size: int) -> bytes:
        return await self.get_provider().thumbnail(data, size)

    async def optimize(
        self, data: bytes, options: OptimizeOptions | None = None
    ) -> bytes:
        return await self.get_provider().optimize(data, options)

    async def get_metadata(self, data: bytes) -> ImageMetadata:
        return await self.get_provider().get_metadata(data)

    async def rotate(self, data: bytes, options: RotateOptions) -> bytes:
        rotate = getattr(self.get_provider(), "rotate", None)
        if not callable(rotate):
            raise NotImplementedError(
                "The bonded image provider does not support rotation."
            )
        return await rotate(data, options)

    async def flip(self, data: bytes) -> bytes:
        flip = getattr(self.get_provider(), "flip", None)
        if not callable(flip):
            raise NotImplementedError(
                "The bonded image provider does not support flip."
            )
        return await flip(data)

    async def flop(self, data: bytes) -> bytes:
        flop = getattr(self.get_provider(), "flop", None)
        if not callable(flop):
            raise NotImplementedError(
                "The bonded image provider does not support flop."
            )
        return await flop(data)
