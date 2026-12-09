"""Local PDF document inspection, merging, and text watermark primitives."""

import re
from asyncio import to_thread
from collections.abc import Mapping, Sequence
from contextlib import suppress
from html import escape
from io import BytesIO
from math import isfinite
from typing import cast

from pypdf import PdfReader, PdfWriter

from molecule_api.image_compositor import parse_css_color
from molecule_api.pdf import PDFMetadata, PDFOptions, WatermarkOptions

_UNIT = re.compile(r"\s*(\d+(?:\.\d+)?|\.\d+)\s*(cm|mm|in|pt|px)?\s*\Z", re.IGNORECASE)
_POINTS = {"": 1, "pt": 1, "cm": 72 / 2.54, "mm": 72 / 25.4, "in": 72, "px": 0.75}


def points(value: str) -> float:
    if (parsed := _UNIT.fullmatch(value)) is None or not isfinite(
        number := float(parsed[1])
    ):
        raise ValueError("Expected a finite PDF dimension in CSS units.")
    return number * _POINTS[(parsed[2] or "").lower()]


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, Mapping):
        return "[object Object]"
    if isinstance(value, (list, tuple)):
        return ",".join(map(_text, value))
    return str(value)


def interpolate_template(
    template: str, data: Mapping[str, object], opening: str, closing: str
) -> str:
    if not opening or not closing:
        raise ValueError("Both PDF template delimiters must be non-empty.")
    pattern = re.compile(re.escape(opening) + r"\s*([\w.]+)\s*" + re.escape(closing))

    def interpolate(match: re.Match[str]) -> str:
        current: object = data
        for part in match[1].split("."):
            current = current.get(part) if isinstance(current, Mapping) else None
        return escape(_text(current), quote=True)

    return pattern.sub(interpolate, template)


def _reader(data: bytes) -> PdfReader:
    return PdfReader(BytesIO(data))


def _count(data: bytes) -> int:
    return len(_reader(data).pages)


def _metadata(data: bytes) -> PDFMetadata:
    reader = _reader(data)
    found: dict[str, object] = {"pageCount": len(reader.pages)}
    if (meta := reader.metadata) is not None:
        for field in ("title", "author", "subject", "creator"):
            if isinstance(value := getattr(meta, field, None), str):
                found[field] = value
        for field, attribute in (
            ("creationDate", "creation_date"),
            ("modificationDate", "modification_date"),
        ):
            with suppress(ValueError, TypeError):
                if (value := getattr(meta, attribute, None)) is not None:
                    found[field] = value
    return cast(PDFMetadata, found)


def _write(pdf: PdfWriter) -> bytes:
    result = BytesIO()
    pdf.write(result)
    return result.getvalue()


def _merge(documents: Sequence[bytes]) -> bytes:
    writer = PdfWriter()
    for document in documents:
        for page in _reader(document).pages:
            writer.add_page(page)
    return _write(writer)


def _watermark(pdf: bytes, text: str, options: WatermarkOptions) -> bytes:
    from reportlab.lib.colors import Color
    from reportlab.pdfgen import canvas

    writer = PdfWriter(clone_from=_reader(pdf))
    size, rotation = options.get("fontSize", 48), options.get("rotation", -45)
    color = parse_css_color(options.get("color", "rgba(0,0,0,0.15)")) or (0, 0, 0, 38)
    opacity = min(1, max(0, options.get("opacity", 0.15))) * color[3] / 255
    for page in writer.pages:
        width, height = float(page.mediabox.width), float(page.mediabox.height)
        temporary = BytesIO()
        overlay = canvas.Canvas(temporary, pagesize=(width, height))
        overlay.setFont("Helvetica", size)
        overlay.setFillColor(
            Color(*(channel / 255 for channel in color[:3]), alpha=opacity)
        )
        left = (width - overlay.stringWidth(text, "Helvetica", size)) / 2
        bottom = (height - size) / 2
        overlay.translate(left, bottom)
        overlay.rotate(rotation)
        overlay.drawString(0, 0, text)
        overlay.save()
        page.merge_page(_reader(temporary.getvalue()).pages[0])
    return _write(writer)


class PDFInspection:
    async def get_page_count(self, pdf: bytes) -> int:
        return await to_thread(_count, pdf)

    async def get_metadata(self, pdf: bytes) -> PDFMetadata:
        return await to_thread(_metadata, pdf)


class LocalPDFDocument(PDFInspection):
    def __init__(
        self, *, open_delimiter: str = "{{", close_delimiter: str = "}}"
    ) -> None:
        self._opening = open_delimiter
        self._closing = close_delimiter

    async def from_html(self, html: str, options: PDFOptions | None = None) -> bytes:
        raise NotImplementedError

    async def from_template(
        self,
        template: str,
        data: Mapping[str, object],
        options: PDFOptions | None = None,
    ) -> bytes:
        html = interpolate_template(template, data, self._opening, self._closing)
        return await self.from_html(html, options)

    async def merge(self, pdfs: Sequence[bytes]) -> bytes:
        return await to_thread(_merge, pdfs)

    async def add_watermark(
        self, pdf: bytes, text: str, options: WatermarkOptions | None = None
    ) -> bytes:
        return await to_thread(_watermark, pdf, text, options or {})
