"""Composite image, color, and gradient layers over a raw RGBA raster."""

import re
from asyncio import to_thread
from collections.abc import Sequence
from dataclasses import dataclass
from itertools import pairwise
from math import floor, isfinite, sqrt
from typing import Literal, NotRequired, Protocol, TypedDict, cast, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n

CompositeFormat = Literal["png", "jpeg", "webp"]
BlendMode = Literal["normal", "multiply", "screen", "overlay"]
type Rgba = tuple[int, int, int, int]
_TRANSPARENT: Rgba = (0, 0, 0, 0)
_COLORS = {
    "transparent": _TRANSPARENT,
    "black": (0, 0, 0, 255),
    "white": (255, 255, 255, 255),
}
_RGB = re.compile(r"rgba?\(\s*([^)]+)\)\Z", re.IGNORECASE)
_HEX = re.compile(r"#([0-9a-f]{3,8})\Z", re.IGNORECASE)
_FLOAT = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?", re.IGNORECASE)


class LayerPosition(TypedDict):
    x: float
    y: float
    width: NotRequired[float]
    height: NotRequired[float]


class GradientStop(TypedDict):
    offset: float
    color: str


class LinearGradient(TypedDict):
    type: Literal["linear"]
    x0: float
    y0: float
    x1: float
    y1: float
    stops: list[GradientStop]


class RadialGradient(TypedDict):
    type: Literal["radial"]
    cx: float
    cy: float
    r: float
    stops: list[GradientStop]


type Gradient = LinearGradient | RadialGradient


class LayerMask(TypedDict):
    data: bytes
    width: int
    height: int


class _Layer(TypedDict):
    position: LayerPosition
    opacity: NotRequired[float]
    blendMode: NotRequired[BlendMode]
    mask: NotRequired[LayerMask]


class ImageLayer(_Layer):
    kind: Literal["image"]
    src: bytes


class FillLayer(_Layer):
    kind: Literal["fill"]
    color: str


class GradientLayer(_Layer):
    kind: Literal["gradient"]
    gradient: Gradient


type Layer = ImageLayer | FillLayer | GradientLayer


class LayeredImage(TypedDict):
    width: int
    height: int
    background: NotRequired[str]
    layers: list[Layer]


class CompositeResize(TypedDict, total=False):
    width: int
    height: int


class CompositeOptions(TypedDict, total=False):
    format: CompositeFormat
    quality: int
    resize: CompositeResize


@dataclass(frozen=True)
class RawImage:
    data: bytes
    width: int
    height: int

    def __post_init__(self) -> None:
        if (
            self.width < 1
            or self.height < 1
            or len(self.data) != self.width * self.height * 4
        ):
            raise ValueError("Raw image must contain four channel bytes per pixel.")


@runtime_checkable
class RasterCodec(Protocol):
    async def decode(self, buffer: bytes) -> RawImage: ...
    async def encode(
        self, raw: RawImage, format: CompositeFormat, quality: int | None = None
    ) -> bytes: ...
    async def resize_raw(self, raw: RawImage, width: int, height: int) -> RawImage: ...


def is_raster_codec(value: object) -> bool:
    return all(
        callable(getattr(value, name, None))
        for name in ("decode", "encode", "resize_raw")
    )


def get_raster_codec(bonds: BondRegistry) -> RasterCodec:
    provider = bonds.get("image")
    locale = I18n(bonds)
    if provider is None:
        raise LookupError(
            locale.translate(
                "image-compositor.error.noImageProvider",
                default='No image provider bonded. Call bond("image", provider) at startup, or pass deps.raster explicitly.',
            )
        )
    if not is_raster_codec(provider):
        raise TypeError(
            locale.translate(
                "image-compositor.error.providerMissingRasterMethods",
                default="Bonded image provider does not expose decode/encode/resizeRaw. Pass deps.raster explicitly, or extend your image bond.",
            )
        )
    return cast(RasterCodec, provider)


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _byte(value: float) -> int:
    return floor(clamp(value, 0, 255) + 0.5)


def _color_component(token: str, *, alpha: bool = False) -> int | None:
    match = _FLOAT.match(token)
    if match is None or not isfinite(value := float(match[0])):
        return None
    if token.endswith("%"):
        return _byte(value / 100 * 255)
    return _byte(value * 255 if alpha else value)


def parse_css_color(color: str) -> Rgba | None:
    value = color.strip().lower()
    if value in _COLORS:
        return _COLORS[value]
    if (hexadecimal := _HEX.fullmatch(value)) is not None:
        digits = hexadecimal[1]
        if len(digits) in (3, 4):
            digits = "".join(digit * 2 for digit in digits)
        if len(digits) == 6:
            digits += "ff"
        if len(digits) == 8:
            red_byte, green_byte, blue_byte, alpha_byte = bytes.fromhex(digits)
            return red_byte, green_byte, blue_byte, alpha_byte
        return None
    if (rgb := _RGB.fullmatch(value)) is None:
        return None
    tokens = [token for token in re.split(r"[\s,/]+", rgb[1]) if token]
    if len(tokens) not in (3, 4):
        return None
    red, green, blue = map(_color_component, tokens[:3])
    alpha = _color_component(tokens[3], alpha=True) if len(tokens) == 4 else 255
    if red is None or green is None or blue is None or alpha is None:
        return None
    return red, green, blue, alpha


def lerp_rgba(first: Rgba, second: Rgba, fraction: float) -> Rgba:
    ratio = clamp(fraction, 0, 1)
    red, green, blue, alpha = (
        _byte(a + (b - a) * ratio) for a, b in zip(first, second, strict=True)
    )
    return red, green, blue, alpha


def blend_channel(mode: BlendMode, source: int, destination: int) -> int:
    if mode == "normal":
        return source
    if mode == "multiply":
        return _byte(source * destination / 255)
    if mode == "screen":
        return _byte(255 - (255 - source) * (255 - destination) / 255)
    if mode == "overlay":
        return _byte(
            2 * source * destination / 255
            if destination < 128
            else 255 - 2 * (255 - source) * (255 - destination) / 255
        )
    raise ValueError(f"Unknown image blend mode {mode!r}.")


def compose_pixel(
    mode: BlendMode,
    opacity: float,
    destination: bytearray,
    dst: int,
    source: bytes | bytearray,
    src: int,
) -> None:
    src_alpha = source[src + 3] / 255 * clamp(opacity, 0, 1)
    if src_alpha <= 0:
        return
    dest_alpha = destination[dst + 3] / 255
    result_alpha = src_alpha + dest_alpha * (1 - src_alpha)
    for channel in range(3):
        old = destination[dst + channel]
        blended = blend_channel(mode, source[src + channel], old)
        destination[dst + channel] = _byte(
            (blended * src_alpha + old * dest_alpha * (1 - src_alpha)) / result_alpha
        )
    destination[dst + 3] = _byte(result_alpha * 255)


def _gradient_at(gradient: Gradient, x: int, y: int, width: int, height: int) -> float:
    if gradient["type"] == "linear":
        start_x, start_y = gradient["x0"] * width, gradient["y0"] * height
        dx, dy = gradient["x1"] * width - start_x, gradient["y1"] * height - start_y
        length_squared = dx * dx + dy * dy
        return (
            clamp(((x - start_x) * dx + (y - start_y) * dy) / length_squared, 0, 1)
            if length_squared
            else 0
        )
    radius = gradient["r"] * max(width, height)
    if radius <= 0:
        return 1
    dx, dy = x - gradient["cx"] * width, y - gradient["cy"] * height
    return clamp(sqrt(dx * dx + dy * dy) / radius, 0, 1)


def _color_at(stops: Sequence[tuple[float, Rgba]], ratio: float) -> Rgba:
    if ratio <= stops[0][0]:
        return stops[0][1]
    if ratio >= stops[-1][0]:
        return stops[-1][1]
    for (low, start), (high, end) in pairwise(stops):
        if low <= ratio <= high:
            return lerp_rgba(start, end, (ratio - low) / (high - low or 1))
    return stops[-1][1]


def _gradient_raster(gradient: Gradient, width: int, height: int) -> RawImage:
    stops = [
        (clamp(stop["offset"], 0, 1), parse_css_color(stop["color"]) or _TRANSPARENT)
        for stop in sorted(gradient["stops"], key=lambda stop: stop["offset"])
    ]
    if not stops:
        return RawImage(bytes(width * height * 4), width, height)
    output = bytearray(width * height * 4)
    for y in range(height):
        for x in range(width):
            offset = (y * width + x) * 4
            output[offset : offset + 4] = bytes(
                _color_at(stops, _gradient_at(gradient, x, y, width, height))
            )
    return RawImage(bytes(output), width, height)


async def _rasterize(layer: Layer, raster: RasterCodec) -> RawImage | None:
    position = layer["position"]
    if layer["kind"] == "image":
        decoded = await raster.decode(layer["src"])
        width = floor(position.get("width", decoded.width))
        height = floor(position.get("height", decoded.height))
        if width <= 0 or height <= 0:
            return None
        if width == decoded.width and height == decoded.height:
            return decoded
        return await raster.resize_raw(decoded, width, height)
    width, height = floor(position.get("width", 0)), floor(position.get("height", 0))
    if width <= 0 or height <= 0:
        return None
    if layer["kind"] == "gradient":
        return await to_thread(_gradient_raster, layer["gradient"], width, height)
    return RawImage(
        bytes(parse_css_color(layer["color"]) or _TRANSPARENT) * (width * height),
        width,
        height,
    )


def _apply_mask(raw: RawImage, mask: LayerMask | None) -> bytes | bytearray:
    if mask is None:
        return raw.data
    width, height = mask["width"], mask["height"]
    gray = mask["data"]
    if width < 1 or height < 1 or len(gray) != width * height:
        raise ValueError("The layer mask must contain one byte per pixel.")
    source = bytearray(raw.data)
    for y in range(raw.height):
        row = min(height - 1, floor(y / raw.height * height))
        for x in range(raw.width):
            col = min(width - 1, floor(x / raw.width * width))
            alpha = (y * raw.width + x) * 4 + 3
            source[alpha] = _byte(source[alpha] * (gray[row * width + col] / 255))
    return source


def _paint(
    base: bytearray, width: int, height: int, raw: RawImage, layer: Layer
) -> None:
    data = _apply_mask(raw, layer.get("mask"))
    dx, dy = floor(layer["position"]["x"] + 0.5), floor(layer["position"]["y"] + 0.5)
    mode, opacity = layer.get("blendMode", "normal"), layer.get("opacity", 1)
    for y in range(max(0, dy), min(height, dy + raw.height)):
        for x in range(max(0, dx), min(width, dx + raw.width)):
            compose_pixel(
                mode,
                opacity,
                base,
                (y * width + x) * 4,
                data,
                ((y - dy) * raw.width + x - dx) * 4,
            )


async def composite_rgba(doc: LayeredImage, raster: RasterCodec) -> RawImage:
    width, height = doc["width"], doc["height"]
    if type(width) is not int or width <= 0 or type(height) is not int or height <= 0:
        raise ValueError("Layered image dimensions must be positive integers.")
    color = parse_css_color(doc.get("background", "")) or _TRANSPARENT
    base = bytearray(bytes(color) * (width * height))
    for layer in doc["layers"]:
        if (raw := await _rasterize(layer, raster)) is not None:
            await to_thread(_paint, base, width, height, raw, layer)
    return RawImage(bytes(base), width, height)


async def composite_image(
    doc: LayeredImage,
    options: CompositeOptions | None = None,
    *,
    raster: RasterCodec | None = None,
    bonds: BondRegistry | None = None,
) -> bytes:
    if raster is None:
        if bonds is None:
            raise LookupError("Pass a raster codec or an application bond registry.")
        raster = get_raster_codec(bonds)
    options = options or {}
    output = await composite_rgba(doc, raster)
    resize = options.get("resize", {})
    width, height = (
        resize.get("width", output.width),
        resize.get("height", output.height),
    )
    if (width, height) != (output.width, output.height):
        output = await raster.resize_raw(output, width, height)
    return await raster.encode(
        output, options.get("format", "png"), options.get("quality")
    )
