"""QR markup and PNGs compatible with Molecule's JavaScript encoder."""

import base64
import math
import re
import struct
import zlib
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal
from inspect import isawaitable
from itertools import pairwise
from typing import Literal, Protocol, TypedDict, cast
from urllib.parse import unquote

from qrcode import QRCode, constants
from qrcode.util import MODE_8BIT_BYTE, QRData

from molecule_api.config import parse_config_number

type QrErrorCorrectionLevel = Literal["L", "M", "Q", "H"]
type QrCodeFormat = Literal["svg", "png", "dataUrl"]
SVG_CONTENT_TYPE = "image/svg+xml"
PNG_CONTENT_TYPE = "image/png"
_CORRECTION = {
    "L": constants.ERROR_CORRECT_L,
    "M": constants.ERROR_CORRECT_M,
    "Q": constants.ERROR_CORRECT_Q,
    "H": constants.ERROR_CORRECT_H,
}
_FINDER = b"\x01\x00\x01\x01\x01\x00\x01"


class GenerateQrCodeOptions(TypedDict, total=False):
    format: QrCodeFormat
    size: float
    errorCorrection: QrErrorCorrectionLevel
    margin: float
    fgColor: str
    bgColor: str


class RenderOptions(TypedDict):
    size: float
    fgColor: str
    bgColor: str


@dataclass(frozen=True)
class QrMatrix:
    modules: tuple[bytes, ...]
    margin: float

    @property
    def module_count(self) -> int:
        return len(self.modules)

    def is_dark(self, row: int, col: int) -> bool:
        if not (0 <= row < self.module_count and 0 <= col < self.module_count):
            raise IndexError(f"{row},{col}")
        return bool(self.modules[row][col])


def _mask_score(modules: tuple[bytes, ...]) -> float:
    side = len(modules)
    penalty = 0
    for row, line in enumerate(modules):
        lines = modules[max(0, row - 1) : row + 2]
        for col, dark in enumerate(line):
            first, last = max(0, col - 1), col + 2
            same = sum(neighbor.count(dark, first, last) for neighbor in lines) - 1
            if same > 5:
                penalty += 3 + same - 5
    for upper, lower in pairwise(modules):
        penalty += 3 * sum(
            upper[col] == upper[col + 1] == lower[col] == lower[col + 1]
            for col in range(side - 1)
        )
    for line in (*modules, *(bytes(column) for column in zip(*modules, strict=True))):
        match = line.find(_FINDER)
        while match >= 0:
            penalty += 40
            match = line.find(_FINDER, match + 1)
    dark_count = sum(line.count(1) for line in modules)
    return penalty + abs(100 * dark_count / side / side - 50) / 5 * 10


def build_matrix(
    value: str, error_correction: QrErrorCorrectionLevel = "M", margin: float = 2
) -> QrMatrix:
    if not isinstance(value, str) or not value:
        raise ValueError("value must be a non-empty string")
    if not math.isfinite(margin) or margin < 0:
        raise ValueError("margin must be a non-negative finite number")
    if error_correction not in _CORRECTION:
        raise ValueError("errorCorrection must be one of: L, M, Q, H")
    qr = QRCode(error_correction=_CORRECTION[error_correction], border=0)
    # qrcode-generator's default byte mode uses the low byte of each UTF-16 unit.
    data = value.encode("utf-16-le", errors="surrogatepass")[::2]
    qr.add_data(QRData(data, mode=MODE_8BIT_BYTE))
    qr.best_fit()

    # The TypeScript dependency evaluates its own mask penalty against the test matrices.
    def score_mask(mask: int) -> float:
        qr.makeImpl(True, mask)
        return _mask_score(tuple(map(bytes, qr.modules)))

    best_mask = min(range(8), key=score_mask)
    qr.makeImpl(False, best_mask)
    return QrMatrix(tuple(map(bytes, qr.modules)), margin)


def _number(value: float) -> str:
    if math.isnan(value):
        return "NaN"
    if math.isinf(value):
        return "Infinity" if value > 0 else "-Infinity"
    if value == 0:
        return "0"
    shortest = repr(float(value))
    if 1e-6 <= abs(value) < 1e21:
        fixed = format(Decimal(shortest), "f")
        return fixed.rstrip("0").rstrip(".") if "." in fixed else fixed
    mantissa, _, exponent = shortest.partition("e")
    return f"{mantissa}e{int(exponent):+d}"


def build_svg_path(matrix: QrMatrix) -> str:
    segments = []
    for row, line in enumerate(matrix.modules):
        col = line.find(1)
        while col >= 0:
            end = line.find(0, col)
            end = matrix.module_count if end == -1 else end
            span = end - col
            segments.append(
                f"M{_number(col + matrix.margin)} {_number(row + matrix.margin)}h{span}v1h-{span}z"
            )
            col = line.find(1, end)
    return "".join(segments)


def _escape(value: str) -> str:
    return (
        value.replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def render_svg(matrix: QrMatrix, options: RenderOptions) -> str:
    size = _number(options["size"])
    total = _number(matrix.module_count + matrix.margin * 2)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}"'
        f' viewBox="0 0 {total} {total}" shape-rendering="crispEdges">'
        f'<rect x="0" y="0" width="{total}" height="{total}" fill="{_escape(options["bgColor"])}"/>'
        f'<path d="{build_svg_path(matrix)}" fill="{_escape(options["fgColor"])}"/>'
        "</svg>"
    )


def parse_color(value: str) -> tuple[int, int, int]:
    match = re.fullmatch(
        r"#?([0-9a-f]{3}|[0-9a-f]{6})", value.strip(), flags=re.IGNORECASE
    )
    if not match:
        raise ValueError(
            f'Unsupported color: {value}. Use 3- or 6-digit hex (e.g. "#000" or "#ff0000").'
        )
    digits = match[1]
    if len(digits) == 3:
        digits = "".join(char * 2 for char in digits)
    red, green, blue = bytes.fromhex(digits)
    return red, green, blue


def _chunk(kind: bytes, data: bytes) -> bytes:
    return (
        struct.pack(">I", len(data))
        + kind
        + data
        + struct.pack(">I", zlib.crc32(kind + data))
    )


def _fractional_scanlines(
    matrix: QrMatrix,
    side: float,
    module_size: int,
    padding: int,
    dark: bytes,
    light: bytes,
) -> bytes:
    """Reproduce the published renderer's buffer offsets for fractional dimensions."""
    stride = side * 3
    rows = math.ceil(side)
    raw = bytearray(int(side * stride))

    def paint_pixel(start: float, color: bytes) -> None:
        for channel, value in enumerate(color):
            location = start + channel
            offset = int(location)
            if location == offset and offset < len(raw):
                raw[offset] = value

    for y in range(rows):
        row = y * stride
        for x in range(rows):
            paint_pixel(row + x * 3, light)

    for row, line in enumerate(matrix.modules):
        for col, cell in enumerate(line):
            if not cell:
                continue
            x_start = padding + (col + matrix.margin) * module_size
            y_start = padding + (row + matrix.margin) * module_size
            for dy in range(module_size):
                row_offset = (y_start + dy) * stride
                for dx in range(module_size):
                    paint_pixel(row_offset + (x_start + dx) * 3, dark)

    filtered = bytearray(int(side * (stride + 1)))
    for y in range(rows):
        row_offset = y * (stride + 1)
        if row_offset == int(row_offset) and row_offset < len(filtered):
            filtered[int(row_offset)] = 0
        source = y * stride
        start = int(row_offset + 1)
        line = raw[int(source) : int(source + stride)]
        length = min(len(line), len(filtered) - start)
        if length > 0:
            filtered[start : start + length] = line[:length]
    return bytes(filtered)


def render_png(matrix: QrMatrix, options: RenderOptions) -> bytes:
    size = options["size"]
    if size <= 0 or not math.isfinite(size):
        raise ValueError("size must be a positive finite number")
    total_modules = matrix.module_count + matrix.margin * 2
    module_size = max(1, math.floor(size / total_modules))
    drawn = module_size * total_modules
    side = max(size, drawn)
    final_size = int(side)
    padding = math.floor((side - drawn) / 2)
    quiet_width = padding + matrix.margin * module_size
    dark = bytes(parse_color(options["fgColor"]))
    light = bytes(parse_color(options["bgColor"]))
    if side != final_size or quiet_width != int(quiet_width):
        compressed = zlib.compress(
            _fractional_scanlines(matrix, side, module_size, padding, dark, light)
        )
    else:
        compressed = _compress_scanlines(
            matrix, module_size, final_size, int(quiet_width), dark, light
        )
    header = struct.pack(">IIBBBBB", final_size, final_size, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", header)
        + _chunk(b"IDAT", compressed)
        + _chunk(b"IEND", b"")
    )


def _compress_scanlines(
    matrix: QrMatrix,
    module_size: int,
    final_size: int,
    quiet: int,
    dark: bytes,
    light: bytes,
) -> bytes:
    blank = b"\x00" + light * final_size
    colors = (light * module_size, dark * module_size)
    right = final_size - quiet - matrix.module_count * module_size
    encoder = zlib.compressobj()
    compressed = [encoder.compress(blank) for _ in range(quiet)]
    for line in matrix.modules:
        pixels = (
            b"\x00"
            + light * quiet
            + b"".join(colors[cell] for cell in line)
            + light * right
        )
        compressed.extend(encoder.compress(pixels) for _ in range(module_size))
    compressed.extend(encoder.compress(blank) for _ in range(right))
    compressed.append(encoder.flush())
    return b"".join(compressed)


async def generate_qr_code(
    value: str, options: GenerateQrCodeOptions | None = None
) -> str | bytes:
    options = options or {}
    format = options.get("format", "svg")
    matrix = build_matrix(
        value, options.get("errorCorrection", "M"), options.get("margin", 2)
    )
    render: RenderOptions = {
        "size": options.get("size", 200),
        "fgColor": options.get("fgColor", "#000"),
        "bgColor": options.get("bgColor", "#fff"),
    }
    if format == "png":
        return render_png(matrix, render)
    if format == "svg":
        return render_svg(matrix, render)
    if format == "dataUrl":
        encoded = base64.b64encode(render_svg(matrix, render).encode()).decode("ascii")
        return f"data:{SVG_CONTENT_TYPE};base64,{encoded}"
    raise ValueError(
        f"Unsupported format: {format}. Expected 'svg' | 'png' | 'dataUrl'."
    )


class QrCodeRequest(TypedDict, total=False):
    params: Mapping[str, str]
    query: Mapping[str, str | Sequence[str]]


class QrCodeResponse(Protocol):
    def set_header(self, name: str, value: str) -> None: ...
    def set_status(self, status: int) -> None: ...
    def send_buffer(self, body: bytes) -> None: ...
    def send_text(self, body: str) -> None: ...
    def send_json(self, body: Mapping[str, str]) -> None: ...


def _query_value(query: Mapping[str, str | Sequence[str]], key: str) -> str | None:
    value = query.get(key)
    return (
        value[0]
        if value and not isinstance(value, str)
        else value
        if isinstance(value, str)
        else None
    )


def _query_number(value: str | None, default: float) -> float:
    if value is None:
        return default
    result = parse_config_number(value)
    return math.nan if result is None else result


def create_qr_code_handler(
    *,
    validate: Callable[[str], Awaitable[None] | None] | None = None,
    max_size: int = 1024,
    default_size: int = 200,
    default_format: QrCodeFormat = "png",
) -> Callable[[QrCodeRequest, QrCodeResponse], Awaitable[None]]:
    async def handle(request: QrCodeRequest, response: QrCodeResponse) -> None:
        def error(message: str) -> None:
            response.set_status(400)
            response.send_json({"error": message})

        raw = request.get("params", {}).get("value")
        if not isinstance(raw, str) or not raw:
            error("Missing path parameter `:value`.")
            return
        value = raw
        if not re.search(r"%(?![0-9a-fA-F]{2})", raw):
            try:
                value = unquote(raw, errors="strict")
            except UnicodeDecodeError:
                pass  # Preserve an invalidly escaped path parameter verbatim.
        if validate:
            try:
                validation = validate(value)
                if isawaitable(validation):
                    await validation
            except Exception as exc:  # noqa: BLE001 - Reflect the supplied validator's error.
                error(str(exc))
                return
        query = request.get("query", {})
        format = _query_value(query, "format")
        if format is None:
            format = default_format
        if format not in ("svg", "png", "dataUrl"):
            error(f'format must be one of: svg, png, dataUrl (got "{format}")')
            return
        raw_size = _query_value(query, "size")
        size = _query_number(raw_size, default_size)
        if raw_size is not None:
            if not math.isfinite(size) or size <= 0:
                error("size must be a positive number")
                return
            if size > max_size:
                error(f"size must be ≤ {max_size}")
                return
        correction = _query_value(query, "errorCorrection")
        if correction is None:
            correction = "M"
        if correction not in ("L", "M", "Q", "H"):
            error("errorCorrection must be one of: L, M, Q, H")
            return
        margin = _query_number(_query_value(query, "margin"), 2)
        if not math.isfinite(margin) or margin < 0:
            error("margin must be a non-negative number")
            return
        if format == "png" and margin > max_size / 2:
            error(f"margin must be ≤ {max_size / 2:g} for PNG output")
            return
        fg, bg = _query_value(query, "fgColor"), _query_value(query, "bgColor")
        result = await generate_qr_code(
            value,
            {
                "format": cast(QrCodeFormat, format),
                "errorCorrection": cast(QrErrorCorrectionLevel, correction),
                "size": size,
                "margin": margin,
                "fgColor": "#000" if fg is None else fg,
                "bgColor": "#fff" if bg is None else bg,
            },
        )
        if isinstance(result, bytes):
            response.set_header("Content-Type", PNG_CONTENT_TYPE)
            response.set_header("Content-Length", str(len(result)))
            response.set_status(200)
            response.send_buffer(result)
        else:
            content_type = (
                "text/plain; charset=utf-8" if format == "dataUrl" else SVG_CONTENT_TYPE
            )
            response.set_header("Content-Type", content_type)
            response.set_status(200)
            response.send_text(result)

    return handle
