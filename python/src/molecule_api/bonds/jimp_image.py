"""A Python image bond matching Jimp's codec and option surface."""

from asyncio import to_thread
from dataclasses import dataclass
from io import BytesIO
from math import ceil, cos, floor, isfinite, radians, sin
from typing import cast

from PIL import Image, ImageOps

from molecule_api.image import (
    CropOptions,
    ImageFormat,
    ImageMetadata,
    OptimizeOptions,
    ResizeOptions,
    RotateOptions,
)

SUPPORTED_FORMATS: tuple[ImageFormat, ...] = ("jpeg", "png", "gif", "tiff")
_INPUT_FORMATS = tuple(format.upper() for format in (*SUPPORTED_FORMATS, "bmp"))


@dataclass(frozen=True)
class JimpConfig:
    default_jpeg_quality: int = 80


def get_supported_formats() -> tuple[ImageFormat, ...]:
    return SUPPORTED_FORMATS


def _unsupported(format: str, direction: str) -> ValueError:
    return ValueError(
        f'jimp does not support the "{format}" {direction} format — '
        f"use @molecule/api-image-sharp for WebP/AVIF. jimp supports: {', '.join(SUPPORTED_FORMATS)}."
    )


def _load(data: bytes) -> tuple[Image.Image, str]:
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        raise _unsupported("webp", "input")
    if data[4:8] == b"ftyp" and data[8:12] in (b"avif", b"avis"):
        raise _unsupported("avif", "input")
    with Image.open(BytesIO(data), formats=_INPUT_FORMATS) as source:
        format = (source.format or "PNG").lower()
        image = ImageOps.exif_transpose(source).convert("RGBA")
        image.info.clear()
        return image, format


def _save(image: Image.Image, format: str, quality: int = 100) -> bytes:
    output = BytesIO()
    if format == "jpeg":
        # Jimp composites a transparent bitmap against its black canvas for encoders
        # without alpha support.
        background = Image.new("RGB", image.size)
        background.paste(image, mask=image.getchannel("A"))
        background.save(output, "JPEG", quality=quality, subsampling=0)
    else:
        image.save(output, format.upper())
    return output.getvalue()


def _dimension(value: float) -> int:
    if not isfinite(value) or value <= 0:
        raise ValueError("Image dimensions must be positive and finite.")
    return max(1, floor(value + 0.5))


def _rotate(image: Image.Image, angle: float) -> Image.Image:
    if not isfinite(angle):
        raise ValueError("Image rotation angle must be finite.")
    angle %= 360
    if angle % 90 == 0:
        return image.rotate(angle, expand=True)
    cosine, sine = cos(radians(angle)), sin(radians(angle))
    width = ceil(abs(image.width * cosine) + abs(image.height * sine)) + 1
    height = ceil(abs(image.width * sine) + abs(image.height * cosine)) + 1
    width += width % 2
    height += height % 2
    side = max(width, height, image.width, image.height)
    canvas = Image.new("RGBA", (side, side))
    canvas.alpha_composite(
        image, ((side - image.width + 1) // 2, (side - image.height + 1) // 2)
    )
    canvas = canvas.rotate(angle)
    left, top = (side - width + 1) // 2, (side - height + 1) // 2
    return canvas.crop((left, top, left + width, top + height))


class JimpImageProvider:
    def __init__(self, config: JimpConfig | None = None) -> None:
        self.config = config or JimpConfig()

    async def resize(self, data: bytes, options: ResizeOptions) -> bytes:
        def resize() -> bytes:
            image, format = _load(data)
            width, height = options.get("width"), options.get("height")
            if width is None and height is None:
                return _save(image, format)
            if width is None:
                assert height is not None
                width = _dimension(image.width * height / image.height)
            elif height is None:
                height = _dimension(image.height * width / image.width)
            return _save(
                image.resize(
                    (_dimension(width), _dimension(height)), Image.Resampling.BILINEAR
                ),
                format,
            )

        return await to_thread(resize)

    async def crop(self, data: bytes, options: CropOptions) -> bytes:
        def crop() -> bytes:
            image, format = _load(data)
            left, top = options["left"], options["top"]
            return _save(
                image.crop(
                    (
                        left,
                        top,
                        left + _dimension(options["width"]),
                        top + _dimension(options["height"]),
                    )
                ),
                format,
            )

        return await to_thread(crop)

    async def convert(
        self, data: bytes, format: ImageFormat, quality: int | None = None
    ) -> bytes:
        if format not in SUPPORTED_FORMATS:
            raise _unsupported(format, "output")
        return await to_thread(
            lambda: _save(_load(data)[0], format, 100 if quality is None else quality)
        )

    async def thumbnail(self, data: bytes, size: int) -> bytes:
        def thumbnail() -> bytes:
            image, format = _load(data)
            target = _dimension(size)
            ratio = max(target / image.width, target / image.height)
            width, height = (
                _dimension(ratio * image.width),
                _dimension(ratio * image.height),
            )
            image = image.resize((width, height), Image.Resampling.BILINEAR)
            left, top = (width - target + 1) // 2, (height - target + 1) // 2
            return _save(image.crop((left, top, left + target, top + target)), format)

        return await to_thread(thumbnail)

    async def optimize(
        self, data: bytes, options: OptimizeOptions | None = None
    ) -> bytes:
        options = options or {}
        format = options.get("format")
        if format is not None and format not in SUPPORTED_FORMATS:
            raise _unsupported(format, "output")

        def optimize() -> bytes:
            image, original = _load(data)
            return _save(
                image,
                format or original,
                options.get("quality", self.config.default_jpeg_quality),
            )

        return await to_thread(optimize)

    async def get_metadata(self, data: bytes) -> ImageMetadata:
        def inspect() -> ImageMetadata:
            image, format = _load(data)
            return {
                "width": image.width,
                "height": image.height,
                "format": format,
                "size": len(data),
                "hasAlpha": cast(tuple[int, int], image.getchannel("A").getextrema())[0]
                < 255,
            }

        return await to_thread(inspect)

    async def rotate(self, data: bytes, options: RotateOptions) -> bytes:
        def rotate() -> bytes:
            image, format = _load(data)
            return _save(_rotate(image, options["angle"]), format)

        return await to_thread(rotate)

    async def flip(self, data: bytes) -> bytes:
        return await to_thread(self._transpose, data, Image.Transpose.FLIP_TOP_BOTTOM)

    async def flop(self, data: bytes) -> bytes:
        return await to_thread(self._transpose, data, Image.Transpose.FLIP_LEFT_RIGHT)

    def _transpose(self, data: bytes, method: Image.Transpose) -> bytes:
        image, format = _load(data)
        return _save(image.transpose(method), format)
