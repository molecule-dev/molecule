"""Create editable PowerPoint decks from structured slide documents."""

import asyncio
import base64
import binascii
import io
import re
from collections import Counter
from collections.abc import Awaitable, Callable, Mapping
from inspect import isawaitable
from math import floor, isfinite
from typing import Any, Literal, NotRequired, TypedDict, cast
from urllib.parse import quote
from xml.etree import ElementTree
from zipfile import ZipFile

from fastapi import Request
from starlette.responses import JSONResponse, Response

type SlideElement = Mapping[str, Any]
type ImageResolver = Callable[[str, SlideElement], bytes | str | Awaitable[bytes | str]]
type BlockedFormat = Literal["icns", "jxl", "heif"]

PPTX_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.presentationml.presentation"
)
_HEIF_BRANDS = frozenset(
    {b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"mif1", b"msf1"}
)
_BLOCKED_NAMES = {"icns": "ICNS", "jxl": "JPEG XL", "heif": "HEIF/HEIC"}
_IMAGE_DATA = re.compile(
    r"(?:data:)?(image/[\w.+-]+);base64,(.*)", re.IGNORECASE | re.DOTALL
)
_FILENAME_CHARS = re.compile(r'[\x00-\x1f\x7f<>:"/\\|?*]+')
_APP_NAMESPACE = (
    "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
)
_IMAGE_LIMIT = 20 * 1024 * 1024


class Slide(TypedDict):
    elements: list[SlideElement]
    layout: NotRequired[Literal["widescreen", "standard"]]
    background: NotRequired[str]
    notes: NotRequired[str]


class Deck(TypedDict):
    slides: list[Slide]
    title: NotRequired[str]
    author: NotRequired[str]
    subject: NotRequired[str]
    company: NotRequired[str]


class ExportPptxOptions(TypedDict, total=False):
    filename: str
    resolveImage: ImageResolver


class ExportPptxResult(TypedDict):
    buffer: bytes
    filename: str
    contentType: str


def sniff_blocked_format(data: bytes) -> BlockedFormat | None:
    if data.startswith(b"icns"):
        return "icns"
    if data.startswith(b"\xff\x0a"):
        return "jxl"
    if data[4:8] == b"ftyp":
        brand = data[8:12]
        if brand == b"jxl ":
            return "jxl"
        if brand in _HEIF_BRANDS:
            return "heif"
    return None


def blocked_format_from_label(label: str | None) -> BlockedFormat | None:
    if not label:
        return None
    if re.search(r"(?:^|[./])icns\b|image/x-icns", label, re.IGNORECASE):
        return "icns"
    if re.search(r"(?:^|[./])jxl\b", label, re.IGNORECASE):
        return "jxl"
    if re.search(r"(?:^|[./])(?:heic|heif)\b", label, re.IGNORECASE):
        return "heif"
    return None


def assert_safe_image_format(
    *, data: bytes | None = None, mime_type: str | None = None, src: str | None = None
) -> None:
    blocked = (
        (sniff_blocked_format(data) if data is not None else None)
        or blocked_format_from_label(mime_type)
        or blocked_format_from_label(src)
    )
    if blocked:
        raise ValueError(
            f"Unsupported image format: {_BLOCKED_NAMES[blocked]}. Use PNG or JPEG."
        )


def sniff_image_mime(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    prefix = data[:256].lstrip()
    if prefix.startswith(b"<") and re.search(rb"<svg[\s>]", prefix):
        return "image/svg+xml"
    return None


async def _image_bytes(
    element: SlideElement, resolver: ImageResolver | None
) -> tuple[bytes, str]:
    sources = [key for key in ("src", "buffer", "data") if key in element]
    if len(sources) != 1:
        raise ValueError("An image element requires exactly one of src, data or buffer")
    key = sources[0]
    value = element[key]
    mime = element.get("mimeType")
    assert_safe_image_format(mime_type=mime, src=value if key == "src" else None)
    if key == "src":
        if resolver is None:
            raise ValueError("Image src requires an application image resolver")
        resolved = resolver(value, element)
        value = await resolved if isawaitable(resolved) else resolved
    if isinstance(value, str):
        match = _IMAGE_DATA.fullmatch(value)
        if match is None:
            raise ValueError("An image data source must contain an image base64 URI")
        mime = match[1].lower()
        assert_safe_image_format(mime_type=mime)
        if len(match[2]) > _IMAGE_LIMIT * 2:
            raise ValueError("Presentation image exceeds the size limit")
        try:
            value = base64.b64decode("".join(match[2].split()), validate=True)
        except binascii.Error:
            raise ValueError("Image data contains invalid base64") from None
    if not isinstance(value, bytes):
        raise TypeError("Presentation images must be bytes or an image data URI")
    if len(value) > _IMAGE_LIMIT:
        raise ValueError("Presentation image exceeds the size limit")
    assert_safe_image_format(data=value[:64], mime_type=mime)
    actual = sniff_image_mime(value) or mime
    if not actual:
        raise ValueError("Could not determine the presentation image format")
    return value, actual


def _pptx_picture(data: bytes, fmt: str) -> bytes:
    if fmt == "image/svg+xml":
        import pyvips

        image = pyvips.Image.svgload_buffer(data)
        if image.width * image.height > 32_000_000:
            raise ValueError("Presentation image dimensions exceed the limit")
        return bytes(image.pngsave_buffer())
    if fmt == "image/webp":
        from PIL import Image

        with Image.open(io.BytesIO(data)) as source:
            if source.width * source.height > 32_000_000:
                raise ValueError("Presentation image dimensions exceed the limit")
            out = io.BytesIO()
            source.save(out, format="PNG")
            return out.getvalue()
    return data


def _add_picture(slide, box, image: tuple[bytes, str], alt_text: str | None) -> None:
    from lxml import etree
    from pptx.opc.constants import RELATIONSHIP_TYPE
    from pptx.opc.package import Part
    from pptx.oxml.ns import qn

    data, fmt = image
    picture = slide.shapes.add_picture(io.BytesIO(_pptx_picture(data, fmt)), *box)
    if alt_text:
        picture.element.nvPicPr.cNvPr.set("descr", alt_text)
    if fmt not in {"image/svg+xml", "image/webp"}:
        return

    slide_part = slide.part
    package = slide_part.package
    media_extension = "svg" if fmt == "image/svg+xml" else "webp"
    part = Part(package.next_image_partname(media_extension), fmt, package, data)
    relationship = slide_part.relate_to(part, RELATIONSHIP_TYPE.IMAGE)
    blip = picture.element.blipFill.blip
    if media_extension == "webp":
        old_relationship = blip.get(qn("r:embed"))
        slide_part.drop_rel(old_relationship)
        blip.set(qn("r:embed"), relationship)
    else:
        # Keep the raster fallback and attach the editable Office SVG extension.
        extensions = etree.SubElement(blip, qn("a:extLst"))
        svg_extension = etree.SubElement(extensions, qn("a:ext"))
        svg_extension.set("uri", "{96DAC541-7B7A-43D3-8B79-37D633B846F1}")
        vector = etree.SubElement(
            svg_extension,
            "{http://schemas.microsoft.com/office/drawing/2016/SVG/main}svgBlip",
        )
        vector.set(qn("r:embed"), relationship)


def sanitize_filename(name: str) -> str:
    clean = " ".join(_FILENAME_CHARS.sub(" ", name).split()) or "deck"
    return clean if clean.lower().endswith(".pptx") else clean + ".pptx"


def _company_property(data: bytes, company: str) -> bytes:
    target = "docProps/app.xml"
    patched = io.BytesIO()
    with ZipFile(io.BytesIO(data)) as source, ZipFile(patched, "w") as output:
        for info in source.infolist():
            xml = source.read(info)
            if info.filename == target:
                root = ElementTree.fromstring(xml)
                name = "{" + _APP_NAMESPACE + "}Company"
                field = root.find(name)
                if field is None:
                    field = ElementTree.SubElement(root, name)
                field.text = company
                xml = ElementTree.tostring(root, encoding="UTF-8", xml_declaration=True)
            output.writestr(info, xml)
    return patched.getvalue()


def _text_box(slide, box, element: SlideElement) -> None:
    from pptx.dml.color import RGBColor
    from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
    from pptx.util import Pt

    frame = slide.shapes.add_textbox(*box).text_frame
    anchors = {
        "top": MSO_ANCHOR.TOP,
        "middle": MSO_ANCHOR.MIDDLE,
        "bottom": MSO_ANCHOR.BOTTOM,
    }
    aligns = {
        "left": PP_ALIGN.LEFT,
        "center": PP_ALIGN.CENTER,
        "right": PP_ALIGN.RIGHT,
        "justify": PP_ALIGN.JUSTIFY,
    }
    frame.vertical_anchor = anchors[element.get("valign", "top")]
    for i, line in enumerate(element["body"].split("\n")):
        paragraph = frame.paragraphs[0] if i == 0 else frame.add_paragraph()
        paragraph.alignment = aligns[element.get("align", "left")]
        run = paragraph.add_run()
        run.text = line
        font = run.font
        if face := element.get("fontFace"):
            font.name = face
        font.size = Pt(element.get("fontSize", 18))
        font.color.rgb = RGBColor.from_string(
            element.get("color", "000000").removeprefix("#").upper()
        )
        for key in ("bold", "italic", "underline"):
            if key in element:
                setattr(font, key, element[key])


def _shape(slide, box, element: SlideElement) -> None:
    from pptx.dml.color import RGBColor
    from pptx.enum.shapes import MSO_AUTO_SHAPE_TYPE, MSO_CONNECTOR
    from pptx.util import Pt

    shapes = {
        "rect": MSO_AUTO_SHAPE_TYPE.RECTANGLE,
        "roundedRect": MSO_AUTO_SHAPE_TYPE.ROUNDED_RECTANGLE,
        "ellipse": MSO_AUTO_SHAPE_TYPE.OVAL,
    }
    if element["shape"] == "line":
        x, y, width, height = box
        shape = slide.shapes.add_connector(
            MSO_CONNECTOR.STRAIGHT, x, y, x + width, y + height
        )
    else:
        shape = slide.shapes.add_shape(shapes[element["shape"]], *box)
        if element["shape"] == "roundedRect" and (radius := element.get("rectRadius")):
            shortest_side = min(box[2].inches, box[3].inches)
            if shortest_side > 0:
                shape.adjustments[0] = (
                    floor(radius / shortest_side * 100_000 + 0.5) / 100_000
                )
        if fill := element.get("fill"):
            shape.fill.solid()
            shape.fill.fore_color.rgb = RGBColor.from_string(
                fill.removeprefix("#").upper()
            )
        else:
            shape.fill.background()
    line = element.get("line") or ("000000" if "lineWidth" in element else None)
    if line:
        shape.line.color.rgb = RGBColor.from_string(line.removeprefix("#").upper())
        shape.line.width = Pt(element.get("lineWidth", 1))
    elif element["shape"] != "line":
        shape.line.fill.background()


def _chart(slide, box, element: SlideElement) -> None:
    from pptx.chart.data import CategoryChartData
    from pptx.enum.chart import XL_CHART_TYPE

    types = {
        "bar": XL_CHART_TYPE.COLUMN_CLUSTERED,
        "line": XL_CHART_TYPE.LINE,
        "pie": XL_CHART_TYPE.PIE,
    }
    kind = element["chart"]
    series = element["series"][:1] if kind == "pie" else element["series"]
    series_points = []
    for item in series:
        counts: Counter[str] = Counter()
        points = {}
        for point in item["data"]:
            label = point["label"]
            counts[label] += 1
            points[label, counts[label]] = point["value"]
        series_points.append(points)
    categories = list(
        dict.fromkeys(category for points in series_points for category in points)
    )
    data = CategoryChartData()
    data.categories = [label for label, _ in categories]
    for item, points in zip(series, series_points, strict=True):
        data.add_series(item["name"], [points.get(category) for category in categories])
    chart = slide.shapes.add_chart(types[kind], *box, data).chart
    chart.has_legend = element.get("showLegend", len(element["series"]) > 1)
    if title := element.get("title"):
        chart.has_title = True
        chart.chart_title.text_frame.text = title


def _build(deck: Deck, images: Mapping[tuple[int, int], tuple[bytes, str]]) -> bytes:
    try:
        from pptx import Presentation
        from pptx.dml.color import RGBColor
        from pptx.util import Inches
    except ImportError:
        raise RuntimeError("PowerPoint export requires the export-pptx extra") from None

    presentation = Presentation()
    layout = next(
        (slide["layout"] for slide in deck["slides"] if slide.get("layout")),
        "widescreen",
    )
    presentation.slide_width = Inches(10 if layout == "standard" else 40 / 3)
    presentation.slide_height = Inches(7.5)
    for attribute in ("title", "author", "subject"):
        if value := deck.get(attribute):
            setattr(presentation.core_properties, attribute, value)
    for i, source in enumerate(deck["slides"]):
        slide = presentation.slides.add_slide(presentation.slide_layouts[6])
        if background := source.get("background"):
            slide.background.fill.solid()
            slide.background.fill.fore_color.rgb = RGBColor.from_string(
                background.removeprefix("#").upper()
            )
        if notes := source.get("notes"):
            slide.notes_slide.notes_text_frame.text = notes
        for j, element in enumerate(source.get("elements", [])):
            dimensions = [element[key] for key in ("x", "y", "w", "h")]
            if not all(
                isinstance(n, (int, float)) and not isinstance(n, bool) and isfinite(n)
                for n in dimensions
            ):
                raise ValueError(
                    "PowerPoint element coordinates and sizes must be finite numbers"
                )
            box = tuple(Inches(n) for n in dimensions)
            match element["kind"]:
                case "text":
                    _text_box(slide, box, element)
                case "shape":
                    _shape(slide, box, element)
                case "chart":
                    _chart(slide, box, element)
                case "image":
                    _add_picture(slide, box, images[i, j], element.get("altText"))
                case _:
                    raise ValueError("Unknown PowerPoint slide element kind")
    output = io.BytesIO()
    presentation.save(output)
    data = output.getvalue()
    company = deck.get("company")
    return _company_property(data, company) if company else data


async def export_pptx(
    deck: Deck, options: ExportPptxOptions | None = None
) -> ExportPptxResult:
    if not isinstance(deck, dict) or not isinstance(deck.get("slides"), list):
        raise TypeError("deck.slides must be an array")
    options = options or {}
    images = {}
    for i, slide in enumerate(deck["slides"]):
        for j, element in enumerate(slide.get("elements", [])):
            if element.get("kind") == "image":
                images[i, j] = await _image_bytes(element, options.get("resolveImage"))
    return {
        "buffer": await asyncio.to_thread(_build, deck, images),
        "filename": sanitize_filename(
            options.get("filename", deck.get("title", "deck"))
        ),
        "contentType": PPTX_CONTENT_TYPE,
    }


type PptxValidator = Callable[[Deck, ExportPptxOptions], None | Awaitable[None]]


def create_pptx_export_handler(
    *, validate: PptxValidator | None = None, resolve_image: ImageResolver | None = None
) -> Callable[[Request], Awaitable[Response]]:
    async def handle(request: Request) -> Response:
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise TypeError("Request body must be a JSON object")
            submitted = body.get("deck", body)
            raw = body.get("options", {})
            if not isinstance(submitted, dict) or not isinstance(
                submitted.get("slides"), list
            ):
                raise TypeError("deck.slides must be an array")
            deck = cast(Deck, submitted)
            if not isinstance(raw, dict):
                raise TypeError("Presentation options must be an object")
            options: ExportPptxOptions = {}
            if isinstance(raw.get("filename"), str):
                options["filename"] = raw["filename"]
            if resolve_image is not None:
                options["resolveImage"] = resolve_image
            if validate is not None:
                checked = validate(deck, options)
                if isawaitable(checked):
                    await checked
            result = await export_pptx(deck, options)
        except (
            AttributeError,
            KeyError,
            ValueError,
            TypeError,
            OverflowError,
        ) as error:
            return JSONResponse({"error": str(error)}, 400)
        name = result["filename"]
        disposition = f'attachment; filename="{name}"'
        if not name.isascii():
            disposition = f"attachment; filename*=UTF-8''{quote(name, safe='')}"
        return Response(
            result["buffer"],
            media_type=result["contentType"],
            headers={"Content-Disposition": disposition},
        )

    return handle
