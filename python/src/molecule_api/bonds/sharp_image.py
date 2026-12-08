"""Sharp image operations backed directly by libvips."""

from asyncio import to_thread
from dataclasses import dataclass
from math import floor, isfinite

import pyvips
from PIL import ImageColor

from molecule_api.image import (
    CropOptions,
    ImageFormat,
    ImageMetadata,
    OptimizeOptions,
    ResizeOptions,
    RotateOptions,
)
from molecule_api.image_compositor import parse_css_color

_EXTENSIONS = {
    "jpeg": ".jpg",
    "png": ".png",
    "webp": ".webp",
    "avif": ".avif",
    "gif": ".gif",
    "tiff": ".tif",
}


@dataclass(frozen=True)
class SharpConfig:
    default_jpeg_quality: int = 80
    default_webp_quality: int = 80
    default_avif_quality: int = 50
    default_png_compression: int = 6
    strip_metadata: bool = True
    progressive: bool = False
    limit_input_pixels: int | bool = 268_402_689


def _size(value: int) -> int:
    if type(value) is not int or value < 1:
        raise ValueError("Image dimensions must be positive integers.")
    return value


def _format(image: pyvips.Image) -> str:
    loader = str(image.get("vips-loader")).split("load", 1)[0]
    if loader == "heif" and image.get("heif-compression") == "av1":
        return "avif"
    return loader


def _has_png_density(data: bytes) -> bool:
    offset = 8
    while offset + 12 <= len(data):
        size = int.from_bytes(data[offset : offset + 4], "big")
        name = data[offset + 4 : offset + 8]
        if name == b"pHYs" and size == 9:
            return True
        if name in (b"IDAT", b"IEND"):
            break
        offset += 12 + size
    return False


def _background(image: pyvips.Image, color: str) -> tuple[pyvips.Image, list[float]]:
    channels = parse_css_color(color)
    if channels is None:
        channels = ImageColor.getcolor(color, "RGBA")
    bands: list[float] = list(channels)
    image = image.colourspace("srgb")
    if bands[3] < 255 and not image.hasalpha():
        image = image.addalpha()
    return image, bands[: image.bands]


def _shrink(
    source_width: int, source_height: int, options: ResizeOptions
) -> tuple[float, float]:
    width = _size(options["width"]) if "width" in options else None
    height = _size(options["height"]) if "height" in options else None
    fit = options.get("fit", "cover")
    if fit not in ("fill", "inside", "outside", "contain", "cover"):
        raise ValueError(f"Unsupported image fit {fit!r}.")
    horizontal = source_width / width if width else 1.0
    vertical = source_height / height if height else 1.0
    if fit != "fill":
        if width and height:
            factor = min if fit in {"cover", "outside"} else max
            horizontal = vertical = factor(horizontal, vertical)
        else:
            horizontal = vertical = horizontal if width else vertical
    if options.get("withoutEnlargement"):
        horizontal, vertical = max(horizontal, 1.0), max(vertical, 1.0)
    return min(horizontal, source_width), min(vertical, source_height)


def _resize(image: pyvips.Image, options: ResizeOptions) -> pyvips.Image:
    horizontal, vertical = _shrink(image.width, image.height, options)
    format = image.format
    resize = (horizontal, vertical) != (1.0, 1.0)
    premultiplied = resize and image.hasalpha()
    if premultiplied:
        image = image.premultiply().cast(format)
    if resize:
        image = image.resize(1 / horizontal, vscale=1 / vertical, kernel="lanczos3")
    width, height = (
        options.get("width", image.width),
        options.get("height", image.height),
    )
    fit = options.get("fit", "cover")
    if fit == "cover" and (width, height) != (image.width, image.height):
        width, height = min(width, image.width), min(height, image.height)
        image = image.crop(
            (image.width - width + 1) // 2,
            (image.height - height + 1) // 2,
            width,
            height,
        )
    elif fit == "contain" and (width, height) != (image.width, image.height):
        image, background = _background(image, options.get("background", "black"))
        if premultiplied and len(background) == 4:
            background = [
                *(channel * background[3] / 255 for channel in background[:3]),
                background[3],
            ]
        image = image.embed(
            max(0, (width - image.width) // 2),
            max(0, (height - image.height) // 2),
            max(width, image.width),
            max(height, image.height),
            extend="background",
            background=background,
        )
    return image.unpremultiply().cast(format) if premultiplied else image


def _shrink_on_load(
    image: pyvips.Image, data: bytes, format: str, shrink: float
) -> pyvips.Image:
    if format == "jpeg":
        factor = next((value for value in (8, 4, 2) if shrink >= value), 1)
        if factor > 1 and int(shrink) == factor:
            factor //= 2
        if factor > 1:
            return pyvips.Image.jpegload_buffer(data, shrink=factor, fail_on="error")
    if format == "webp" and shrink > 1:
        return pyvips.Image.webpload_buffer(data, scale=1 / shrink, fail_on="error")
    if format in {"svg", "pdf"} and shrink != 1:
        load = (
            pyvips.Image.svgload_buffer
            if format == "svg"
            else pyvips.Image.pdfload_buffer
        )
        return load(data, scale=1 / shrink, fail_on="error")
    return image


class SharpImageProvider:
    def __init__(self, config: SharpConfig | None = None) -> None:
        self.config = config or SharpConfig()

    def _load(self, data: bytes, *, limit_input: bool = True) -> pyvips.Image:
        image = pyvips.Image.new_from_buffer(data, "", fail_on="error")
        if data.startswith(b"\x89PNG\r\n\x1a\n") and not _has_png_density(data):
            image = image.copy(xres=1.0, yres=1.0)
        limit = self.config.limit_input_pixels
        if limit is True:
            limit = 268_402_689
        if limit_input and limit and image.width * image.height > limit:
            raise ValueError("Input image exceeds the pixel limit.")
        return image

    def _save(
        self,
        image: pyvips.Image,
        format: str,
        *,
        configured: bool = False,
        quality: int | None = None,
        keep: bool = False,
    ) -> bytes:
        if format not in _EXTENSIONS:
            format = "png" if format in ("svg", "pdf") else "jpeg"
        options: dict[str, object] = {"keep": "all" if keep else "none"}
        if format in ("jpeg", "webp", "avif", "tiff"):
            defaults = {
                "jpeg": self.config.default_jpeg_quality,
                "webp": self.config.default_webp_quality,
                "avif": self.config.default_avif_quality,
                "tiff": self.config.default_jpeg_quality,
            }
            if quality is not None and (
                type(quality) is not int or not 1 <= quality <= 100
            ):
                raise ValueError("Image quality must be an integer between 1 and 100.")
            if configured:
                options["Q"] = quality if quality is not None else defaults[format]
            elif format in ("jpeg", "webp", "tiff"):
                options["Q"] = 80
            if format == "jpeg":
                options["optimize_coding"] = True
        if format == "png":
            options["compression"] = (
                self.config.default_png_compression if configured else 6
            )
        if configured and format in ("jpeg", "png"):
            options["interlace"] = self.config.progressive
        if format == "avif":
            options.update(
                compression="av1",
                Q=options.get("Q", 50),
                effort=4,
                subsample_mode="off",
            )
        if format == "gif":
            options.update(
                effort=7,
                reuse=True,
                interframe_maxerror=0,
                interpalette_maxerror=3,
                dither=1.0,
            )
        if format == "tiff":
            options.update(
                compression="jpeg",
                predictor="horizontal",
                xres=1.0,
                yres=1.0,
                resunit="inch",
            )
        return image.write_to_buffer(_EXTENSIONS[format], **options)

    async def resize(self, data: bytes, options: ResizeOptions) -> bytes:
        return await to_thread(self._resize, data, options, True)

    def _resize(self, data: bytes, options: ResizeOptions, orient: bool) -> bytes:
        image = self._load(data)
        format = _format(image)
        width, height = image.width, image.height
        if (
            orient
            and image.get_typeof("orientation")
            and image.get("orientation") in {5, 6, 7, 8}
        ):
            width, height = height, width
        image = _shrink_on_load(
            image, data, format, min(_shrink(width, height, options))
        )
        if orient:
            image = image.autorot()
        return self._save(
            _resize(image, options),
            format,
            keep=orient and not self.config.strip_metadata,
        )

    async def crop(self, data: bytes, options: CropOptions) -> bytes:
        def crop() -> bytes:
            image = self._load(data)
            output = image.crop(
                options["left"],
                options["top"],
                _size(options["width"]),
                _size(options["height"]),
            )
            return self._save(output, _format(image))

        return await to_thread(crop)

    async def convert(
        self, data: bytes, format: ImageFormat, quality: int | None = None
    ) -> bytes:
        if format not in _EXTENSIONS:
            raise ValueError(f"Unsupported image format {format!r}.")
        return await to_thread(
            lambda: self._save(
                self._load(data), format, configured=True, quality=quality
            )
        )

    async def thumbnail(self, data: bytes, size: int) -> bytes:
        return await to_thread(
            self._resize, data, {"width": size, "height": size}, False
        )

    async def optimize(
        self, data: bytes, options: OptimizeOptions | None = None
    ) -> bytes:
        options = options or {}

        def optimize() -> bytes:
            image = self._load(data)
            return self._save(
                image.autorot(),
                options.get("format") or _format(image),
                configured=True,
                quality=options.get("quality"),
                keep=not options.get("stripMetadata", self.config.strip_metadata),
            )

        return await to_thread(optimize)

    async def get_metadata(self, data: bytes) -> ImageMetadata:
        def inspect() -> ImageMetadata:
            image = self._load(data, limit_input=False)
            format = _format(image)
            result: ImageMetadata = {
                "width": image.width,
                "height": image.height,
                "format": "heif" if format == "avif" else format,
                "size": len(data),
                "hasAlpha": bool(image.hasalpha()),
                "channels": image.bands,
            }
            if image.xres > 1:
                result["density"] = floor(image.xres * 25.4 + 0.5)
            elif format == "png" and not _has_png_density(data):
                result["density"] = 72
            if image.get_typeof("orientation"):
                result["orientation"] = int(image.get("orientation"))
            return result

        return await to_thread(inspect)

    async def rotate(self, data: bytes, options: RotateOptions) -> bytes:
        def rotate() -> bytes:
            angle = options["angle"]
            if not isfinite(angle):
                raise ValueError("Image rotation angle must be finite.")
            image = self._load(data)
            format = _format(image)
            angle %= 360
            if angle in (0, 90, 180, 270):
                output = image.rot(f"d{int(angle)}")
            else:
                image, background = _background(
                    image, options.get("background", "black")
                )
                output = image.rotate(angle, background=background)
            return self._save(output, format)

        return await to_thread(rotate)

    async def flip(self, data: bytes) -> bytes:
        return await to_thread(self._flip, data, "vertical")

    async def flop(self, data: bytes) -> bytes:
        return await to_thread(self._flip, data, "horizontal")

    def _flip(self, data: bytes, direction: str) -> bytes:
        image = self._load(data)
        return self._save(image.flip(direction), _format(image))
