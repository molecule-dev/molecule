"""A Python image bond matching Jimp's codec and option surface."""

from asyncio import to_thread
from collections.abc import Iterator
from dataclasses import dataclass
from io import BytesIO
from math import ceil, cos, floor, fmod, isfinite, pi, sin
from typing import cast

import numpy as np
from numpy.typing import NDArray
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
    if not isfinite(value) or value < 0:
        raise ValueError("Image dimensions must be nonnegative and finite.")
    return max(1, floor(value + 0.5))


type _RgbaArray = NDArray[np.uint8] | NDArray[np.float32]


def _area_weights(
    size: int, target: int, stride: int
) -> Iterator[list[tuple[int, float]]]:
    """Partition the source into the weighted spans used by Jimp's shrink passes."""
    ratio = size / target
    index = 0
    consumed = 0.0
    for _ in range(target):
        remaining = ratio
        weights = []
        while remaining > 0 and index < size:
            available = 1 + index * stride - consumed
            weights.append((index, min(remaining, available)))
            if remaining < available:
                consumed += remaining
                break
            remaining -= available
            index += 1
            consumed = float(index * stride)
        yield weights


def _resize_axis(source: _RgbaArray, target: int, axis: int) -> _RgbaArray:
    samples = np.moveaxis(source, axis, 0)
    size, length, _ = samples.shape
    if size == target:
        return source
    output = np.zeros((target, length, 4), dtype=np.float32 if axis == 1 else np.uint8)

    def put(index: int, values: NDArray[np.float64]) -> None:
        output[index] = values if axis == 1 else np.floor(values + 0.5)

    ratio = size / target
    if ratio < 1:
        position = 0.0
        for index in range(target):
            offset = position - 1 / 3
            if offset < 0:
                values = samples[0]
            elif offset >= size - 1:
                values = samples[-1]
            else:
                first = floor(offset)
                weight = offset - first
                values = (
                    samples[first].astype(np.float64) * (1 - weight)
                    + samples[first + 1].astype(np.float64) * weight
                )
            put(index, values.astype(np.float64, copy=False))
            position += ratio
    else:
        stride = 4 if axis == 1 else length * 4
        for index, weights in enumerate(_area_weights(size, target, stride)):
            channels = np.zeros((length, 4), dtype=np.float32)
            covered = np.zeros(length, dtype=np.float64)
            for source_index, weight in weights:
                rgba = samples[source_index].astype(np.float64)
                visible = rgba[:, 3] != 0
                channels[:, :3] = (
                    channels[:, :3] + rgba[:, :3] * visible[:, None] * weight
                )
                channels[:, 3] = channels[:, 3] + rgba[:, 3] * weight
                covered += visible * weight
            values = channels.astype(np.float64)
            denominator = covered[:, None]
            values[:, :3] = np.divide(
                values[:, :3],
                denominator,
                out=np.zeros_like(values[:, :3]),
                where=denominator != 0,
            )
            values[:, 3] *= 1 / ratio
            put(index, values)
    return np.moveaxis(output, 0, axis)


def _resize(image: Image.Image, width: int, height: int) -> Image.Image:
    if image.size == (width, height):
        return image
    pixels = _resize_axis(np.asarray(image), width, 1)
    pixels = _resize_axis(pixels, height, 0)
    return Image.fromarray(pixels.astype(np.uint8, copy=False))


def _rotate(image: Image.Image, angle: float) -> Image.Image:
    if not isfinite(angle):
        raise ValueError("Image rotation angle must be finite.")
    angle = fmod(angle, 360)
    if angle % 90 == 0:
        return image.rotate(angle, expand=True)
    radians = angle * pi / 180
    cosine, sine = cos(radians), sin(radians)
    width = ceil(abs(image.width * cosine) + abs(image.height * sine)) + 1
    height = ceil(abs(image.width * sine) + abs(image.height * cosine)) + 1
    width += width % 2
    height += height % 2
    side = max(width, height, image.width, image.height)
    pixels = np.zeros((side, side, 4), dtype=np.uint8)
    alpha_source = np.asarray(image, dtype=np.float64) / 255
    alpha = alpha_source[:, :, 3:4]
    rgb = alpha_source[:, :, :3]
    rgb[:] = np.divide(rgb * alpha, alpha, out=np.zeros_like(rgb), where=alpha != 0)
    image_x = (side - image.width + 1) // 2
    image_y = (side - image.height + 1) // 2
    pixels[image_y : image_y + image.height, image_x : image_x + image.width] = (
        alpha_source * 255
    )
    left, top = (side - width + 1) // 2, (side - height + 1) // 2
    output = np.zeros((height, width, 4), dtype=np.uint8)
    midpoint = side / 2
    centre = midpoint + 0.5
    x = np.arange(left + 1, left + width + 1, dtype=np.float64) - midpoint
    for row in range(height):
        y = top + row + 1 - midpoint
        source_x = cosine * x - sine * y + centre
        source_y = cosine * y + sine * x + centre
        visible = (
            (source_x >= 0) & (source_x < side) & (source_y >= 0) & (source_y < side)
        )
        output[row, visible] = pixels[
            source_y[visible].astype(np.intp), source_x[visible].astype(np.intp)
        ]
    return Image.fromarray(output)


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
                _resize(image, _dimension(width), _dimension(height)),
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
            image = _resize(image, width, height)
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
