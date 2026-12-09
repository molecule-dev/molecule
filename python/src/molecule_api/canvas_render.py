"""Serialize a canvas scene to SVG, PNG, or the shared PDF container."""

import asyncio
import base64
import math
import re
from collections.abc import Awaitable, Callable, Mapping
from inspect import isawaitable
from typing import Any, Literal, NotRequired, TypedDict, cast

from fastapi import Request
from starlette.responses import JSONResponse, Response

from molecule_api.canvas_native import canvas_packages, render_managed_png

type CanvasRenderFormat = Literal["png", "svg", "pdf"]
type Layer = Mapping[str, Any]
type RasterAdapter = Callable[[bytes, int, int], bytes]

PNG_CONTENT_TYPE = "image/png"
SVG_CONTENT_TYPE = "image/svg+xml"
PDF_CONTENT_TYPE = "application/pdf"
_GEOMETRY = {
    "rect": ("x", "y", "width", "height"),
    "ellipse": ("x", "y", "width", "height"),
    "line": ("x1", "y1", "x2", "y2"),
    "path": (),
    "text": ("x", "y"),
    "image": ("x", "y", "width", "height"),
    "group": (),
}
_TRANSFORM = ("x", "y", "rotation", "scaleX", "scaleY", "opacity")
_ANCHORS = {"left": "start", "center": "middle", "right": "end"}
_BASELINES = {"top": "hanging", "middle": "middle", "bottom": "text-after-edge"}
_INLINE_RASTER = re.compile(r"(?i)^data:image/(?:png|jpe?g|gif|webp);base64,")
_RGB = re.compile(r"rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)")


class CanvasDocument(TypedDict):
    width: float
    height: float
    background: NotRequired[str]
    layers: list[Layer]


class RenderOptions(TypedDict):
    format: CanvasRenderFormat
    width: NotRequired[float]
    height: NotRequired[float]
    dpi: NotRequired[float]


class RenderResult(TypedDict):
    buffer: bytes
    contentType: str
    extension: CanvasRenderFormat


def _finite(value: object) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _num(value: float) -> str:
    if not _finite(value):
        raise ValueError("Canvas numbers must be finite")
    if value == int(value):
        return str(int(value))
    return f"{value:.4f}".rstrip("0").rstrip(".")


def _attr(name: str, value: str) -> str:
    safe = value.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
    return f' {name}="{safe}"'


def _number_attrs(source: Layer, names: tuple[str, ...]) -> str:
    return "".join(_attr(name, _num(source[name])) for name in names)


def _transform(layer: Layer) -> str:
    parts = []
    dx, dy = layer.get("x", 0), layer.get("y", 0)
    if dx or dy:
        parts.append(f"translate({_num(dx)},{_num(dy)})")
    if rotation := layer.get("rotation"):
        parts.append(f"rotate({_num(rotation)})")
    if "scaleX" in layer or "scaleY" in layer:
        sx, sy = layer.get("scaleX", 1), layer.get("scaleY", 1)
        parts.append(f"scale({_num(sx)},{_num(sy)})")
    opacity = layer.get("opacity", 1)
    result = _attr("transform", " ".join(parts)) if parts else ""
    return result + (_attr("opacity", _num(opacity)) if opacity != 1 else "")


def _stroke(layer: Layer) -> str:
    if color := layer.get("stroke"):
        return _attr("stroke", color) + _attr(
            "stroke-width", _num(layer.get("strokeWidth", 1))
        )
    return ""


def _image_href(layer: Layer) -> str:
    sources = [name for name in ("src", "data", "buffer") if name in layer]
    if len(sources) != 1:
        raise ValueError("An image layer requires exactly one of src, data or buffer")
    source = sources[0]
    if source == "src":
        return str(layer[source])
    if source == "data":
        data = str(layer[source])
        return data if data.startswith("data:") else "data:" + data
    data = base64.b64encode(layer[source]).decode("ascii")
    return f"data:{layer.get('mimeType', 'image/png')};base64,{data}"


def _layer_svg(layer: Layer, *, raster: bool) -> str:
    kind = layer["kind"]
    if kind not in _GEOMETRY:
        raise ValueError("Unknown canvas layer kind")
    transform = _transform(layer)
    if kind == "group":
        layers = "".join(
            _layer_svg(child, raster=raster) for child in layer["children"]
        )
        return f"<g{transform}>{layers}</g>"
    geometry = _number_attrs(layer, _GEOMETRY[kind])
    if kind == "text":
        attrs = (
            _attr("font-family", layer.get("fontFamily", "sans-serif"))
            + _attr("font-size", _num(layer.get("fontSize", 16)))
            + _attr("font-weight", str(layer.get("fontWeight", "normal")))
        )
        if layer.get("italic"):
            attrs += _attr("font-style", "italic")
        attrs += _attr("fill", layer.get("fill", "#000000")) + _stroke(layer)
        attrs += _attr("text-anchor", _ANCHORS.get(layer.get("align", "left"), "start"))
        attrs += _attr(
            "dominant-baseline",
            _BASELINES.get(layer.get("baseline", "alphabetic"), "alphabetic"),
        )
        text = (
            layer["text"]
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
        )
        return f"<text{geometry}{attrs}{transform}>{text}</text>"
    if kind == "image":
        href = _image_href(layer)
        if raster and not _INLINE_RASTER.match(href):
            raise ValueError(
                "The built-in raster adapter requires an inline raster image"
            )
        name = "xlink:href" if raster else "href"
        return f"<image{geometry}{_attr(name, href)}{transform}/>"
    if kind == "ellipse":
        rx, ry = layer["width"] / 2, layer["height"] / 2
        geometry = _number_attrs(
            {"cx": layer["x"] + rx, "cy": layer["y"] + ry, "rx": rx, "ry": ry},
            ("cx", "cy", "rx", "ry"),
        )
    elif kind == "path":
        geometry = _attr("d", layer["d"])
    elif kind == "rect" and layer.get("radius", 0) > 0:
        radius = _num(layer["radius"])
        geometry += _attr("rx", radius) + _attr("ry", radius)
    fill = _attr("fill", "none" if kind == "line" else layer.get("fill") or "none")
    return f"<{kind}{geometry}{fill}{_stroke(layer)}{transform}/>"


def _size(doc: CanvasDocument, options: RenderOptions) -> tuple[float, float]:
    return options.get("width", doc["width"]), options.get("height", doc["height"])


def _svg(
    doc: CanvasDocument, width: float, height: float, *, raster: bool = False
) -> bytes:
    original_width, original_height = _num(doc["width"]), _num(doc["height"])
    root = (
        '<svg xmlns="http://www.w3.org/2000/svg"'
        + _attr("width", _num(width))
        + _attr("height", _num(height))
        + _attr("viewBox", f"0 0 {original_width} {original_height}")
    )
    if raster:
        root += ' xmlns:xlink="http://www.w3.org/1999/xlink" preserveAspectRatio="none"'
    parts = [root + ">"]
    if background := doc.get("background"):
        parts.append(
            f'<rect x="0" y="0" width="{original_width}" height="{original_height}"'
            + _attr("fill", background)
            + "/>"
        )
    parts.extend(_layer_svg(layer, raster=raster) for layer in doc["layers"])
    parts.append("</svg>")
    return "".join(parts).encode("utf-8")


def render_svg(doc: CanvasDocument, options: RenderOptions) -> bytes:
    return _svg(doc, *_size(doc, options))


def _color_components(color: str) -> tuple[float, float, float]:
    if match := re.fullmatch(r"#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})", color):
        digits = match[1]
        if len(digits) == 3:
            digits = "".join(ch * 2 for ch in digits)
        red, green, blue = (int(digits[i : i + 2], 16) / 255 for i in (0, 2, 4))
        return red, green, blue
    if match := _RGB.search(color):
        return int(match[1]) / 255, int(match[2]) / 255, int(match[3]) / 255
    return 1, 1, 1


def _pdf_stream(data: bytes, attributes: bytes = b"") -> bytes:
    return (
        b"<< "
        + attributes
        + f"/Length {len(data)} >>\nstream\n".encode()
        + data
        + b"\nendstream"
    )


def render_pdf(doc: CanvasDocument, options: RenderOptions) -> bytes:
    width, height = _size(doc, options)
    w, h = _num(width), _num(height)
    stream: list[str] = []
    if background := doc.get("background"):
        rgb = " ".join(_num(value) for value in _color_components(background))
        stream.extend((f"{rgb} rg", f"0 0 {w} {h} re f"))
    stream.extend(
        (
            "BT",
            "/F1 12 Tf",
            f"1 0 0 1 12 {_num(height - 24)} Tm",
            rf"(canvas \({len(doc['layers'])} layers\)) Tj",
            "ET",
        )
    )
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] "
            "/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"
        ).encode(),
        _pdf_stream("\n".join(stream).encode()),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        _pdf_stream(
            render_svg(doc, options), b"/Type /EmbeddedFile /Subtype /image#2Bsvg+xml "
        ),
    ]
    document = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = ["0000000000 65535 f \n"]
    for identifier, obj in enumerate(objects, start=1):
        offsets.append(f"{len(document):010d} 00000 n \n")
        document.extend(f"{identifier} 0 obj\n".encode() + obj + b"\nendobj\n")
    xref = len(document)
    entries = "".join(offsets)
    document.extend(
        (
            f"xref\n0 {len(offsets)}\n{entries}trailer\n"
            f"<< /Size {len(offsets)} /Root 1 0 R /Info 2 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n"
        ).encode()
    )
    return bytes(document)


def _vips_raster(svg: bytes, width: int, height: int) -> bytes:
    try:
        import pyvips
    except ImportError:
        raise RuntimeError("PNG rendering requires the canvas-render extra") from None
    image = pyvips.Image.svgload_buffer(svg)
    if (image.width, image.height) != (width, height):
        raise ValueError("The canvas rasterizer returned unexpected dimensions")
    return bytes(image.pngsave_buffer())


async def render_png(
    doc: CanvasDocument, options: RenderOptions, *, adapter: RasterAdapter | None = None
) -> bytes:
    width, height = _size(doc, options)
    dpi = options.get("dpi", 1)
    pixels_w, pixels_h = (
        max(1, math.floor(width * dpi + 0.5)),
        max(1, math.floor(height * dpi + 0.5)),
    )
    if max(pixels_w, pixels_h) > 32_768 or pixels_w * pixels_h > 64_000_000:
        raise ValueError("Requested PNG dimensions exceed the canvas raster limit")
    svg = _svg(doc, pixels_w, pixels_h, raster=True)
    if adapter is None and (packages := canvas_packages()) is not None:
        return await render_managed_png(doc, options, packages)
    return await asyncio.to_thread(adapter or _vips_raster, svg, pixels_w, pixels_h)


async def render_canvas_document(
    doc: CanvasDocument, options: RenderOptions, *, adapter: RasterAdapter | None = None
) -> RenderResult:
    if not isinstance(doc.get("layers"), list):
        raise TypeError("doc.layers must be an array")
    if not _finite(doc.get("width")) or not _finite(doc.get("height")):
        raise TypeError("doc.width and doc.height must be numbers")
    match output := options["format"]:
        case "png":
            buffer, mime = (
                await render_png(doc, options, adapter=adapter),
                PNG_CONTENT_TYPE,
            )
        case "svg":
            buffer, mime = render_svg(doc, options), SVG_CONTENT_TYPE
        case "pdf":
            buffer, mime = render_pdf(doc, options), PDF_CONTENT_TYPE
        case _:
            raise ValueError("Canvas format must be png, svg or pdf")
    return {"buffer": buffer, "contentType": mime, "extension": output}


def _valid_layer(layer: object, depth: int = 0) -> bool:
    if not isinstance(layer, Mapping) or depth >= 32:
        return False
    kind = layer.get("kind")
    if not isinstance(kind, str) or kind not in _GEOMETRY:
        return False
    if not all(_finite(layer.get(key)) for key in _GEOMETRY[kind]):
        return False
    if not all(_finite(layer[key]) for key in _TRANSFORM if key in layer):
        return False
    if kind == "group":
        children = layer.get("children")
        return isinstance(children, list) and all(
            _valid_layer(item, depth + 1) for item in children
        )
    if kind == "image":
        return (
            sum(name in layer for name in ("src", "data")) == 1
            and all(
                isinstance(layer[name], str)
                for name in ("src", "data", "mimeType")
                if name in layer
            )
            and "buffer" not in layer
        )
    if any(
        not isinstance(layer[name], str) for name in ("fill", "stroke") if name in layer
    ):
        return False
    if "strokeWidth" in layer and not _finite(layer["strokeWidth"]):
        return False
    if kind == "path":
        return isinstance(layer.get("d"), str)
    if kind == "rect":
        return "radius" not in layer or _finite(layer["radius"])
    if kind == "text":
        return (
            isinstance(layer.get("text"), str)
            and isinstance(layer.get("fontFamily", ""), str)
            and _finite(layer.get("fontSize", 16))
            and (
                isinstance(layer.get("fontWeight", ""), str)
                or _finite(layer.get("fontWeight"))
            )
            and isinstance(layer.get("italic", False), bool)
            and layer.get("align", "left") in ("left", "center", "right")
            and layer.get("baseline", "alphabetic")
            in ("top", "middle", "alphabetic", "bottom")
        )
    return True


type CanvasValidator = Callable[[CanvasDocument, RenderOptions], None | Awaitable[None]]


def create_canvas_render_handler(
    *, filename: str = "canvas", validate: CanvasValidator | None = None
) -> Callable[[Request], Awaitable[Response]]:
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+", filename):
        raise ValueError("The canvas response filename contains invalid characters")

    async def handler(request: Request) -> Response:
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict):
            return JSONResponse({"error": "Request body must be a JSON object"}, 400)
        doc = body.get("doc")
        if doc is None:
            doc = body.get("document")
        options = body.get("options")
        if not isinstance(doc, dict):
            return JSONResponse(
                {"error": "Request body must contain `doc` (the canvas document)"}, 400
            )
        layers = doc.get("layers")
        if not isinstance(layers, list):
            return JSONResponse({"error": "doc.layers must be an array"}, 400)
        if any(type(doc.get(name)) not in {int, float} for name in ("height", "width")):
            return JSONResponse(
                {"error": "doc.width and doc.height must be numbers"}, 400
            )
        if not isinstance(options, dict) or options.get("format") not in (
            "svg",
            "png",
            "pdf",
        ):
            return JSONResponse(
                {"error": "options.format must be one of: png, svg, pdf"}, 400
            )
        if not all(_finite(doc.get(name)) for name in ("height", "width")) or (
            "background" in doc and not isinstance(doc["background"], str)
        ):
            return JSONResponse(
                {"error": "doc dimensions and background must be valid"}, 400
            )
        if not all(_valid_layer(layer) for layer in layers):
            return JSONResponse({"error": "doc.layers contains a malformed layer"}, 400)
        if not all(
            _finite(options[name])
            for name in ("height", "width", "dpi")
            if name in options
        ):
            return JSONResponse(
                {
                    "error": "options.width, options.height and options.dpi must be numbers"
                },
                400,
            )
        document, render_options = (
            cast(CanvasDocument, doc),
            cast(RenderOptions, options),
        )
        if validate is not None:
            try:
                validation = validate(document, render_options)
                if isawaitable(validation):
                    await validation
            except Exception as error:  # noqa: BLE001 - the validator defines its own refusal types
                return JSONResponse({"error": str(error) or "Validation failed"}, 400)
        try:
            result = await render_canvas_document(document, render_options)
        except ValueError as error:
            return JSONResponse({"error": str(error)}, 400)
        return Response(
            result["buffer"],
            media_type=result["contentType"],
            headers={
                "Content-Disposition": f'attachment; filename="{filename}.{result["extension"]}"',
                "X-Content-Type-Options": "nosniff",
            },
        )

    return handler
