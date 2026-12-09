"""Programmatic PDFKit-style layout with ReportLab and local PDF operations."""

from __future__ import annotations

from asyncio import to_thread
from dataclasses import dataclass, field
from html import escape
from html.parser import HTMLParser
from io import BytesIO

from reportlab.lib import pagesizes
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import (
    HRFlowable,
    ListFlowable,
    ListItem,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
)

from molecule_api.bonds.pdf_document import LocalPDFDocument, points
from molecule_api.pdf import PDFOptions

_SIZES = {
    "A3": pagesizes.A3,
    "A4": pagesizes.A4,
    "A5": pagesizes.A5,
    "Letter": pagesizes.LETTER,
    "Legal": pagesizes.LEGAL,
    "Tabloid": pagesizes.TABLOID,
}
_VOID = frozenset({"br", "hr", "img", "input", "link", "meta", "base", "source", "wbr"})
_IGNORED = frozenset({"script", "style", "head", "template"})
_BLOCKS = frozenset(
    {
        "div",
        "section",
        "article",
        "body",
        "main",
        "header",
        "footer",
        "aside",
        "blockquote",
        "html",
        "figure",
    }
)
_HEADINGS = {f"h{i + 1}": points for i, points in enumerate((28, 24, 20, 16, 14, 12))}


@dataclass
class _Node:
    name: str
    children: list[str | _Node] = field(default_factory=list)


class _HTML(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node("body")
        self._parents = [self.root]

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        node = _Node(tag)
        self._parents[-1].children.append(node)
        if tag not in _VOID:
            self._parents.append(node)

    def handle_endtag(self, tag: str) -> None:
        for index in range(len(self._parents) - 1, 0, -1):
            if self._parents[index].name == tag:
                del self._parents[index:]
                break

    def handle_data(self, data: str) -> None:
        self._parents[-1].children.append(data)


def _inline(node: str | _Node) -> str:
    if isinstance(node, str):
        return escape(node, quote=False)
    if node.name in _IGNORED:
        return ""
    if node.name == "br":
        return "<br/>"
    content = "".join(map(_inline, node.children))
    if node.name in ("strong", "b"):
        return "<b>" + content + "</b>"
    if node.name in ("em", "i"):
        return "<i>" + content + "</i>"
    return content


@dataclass(frozen=True)
class PDFKitConfig:
    default_font: str = "Helvetica"
    default_font_size: float = 12
    line_height: float = 1.2
    template_open_delimiter: str = "{{"
    template_close_delimiter: str = "}}"


class PDFKitPDF(LocalPDFDocument):
    def __init__(self, config: PDFKitConfig | None = None) -> None:
        self.config = config or PDFKitConfig()
        super().__init__(
            open_delimiter=self.config.template_open_delimiter,
            close_delimiter=self.config.template_close_delimiter,
        )

    def _style(self, size: float, *, heading: bool = False) -> ParagraphStyle:
        return ParagraphStyle(
            "Heading" if heading else "Body",
            fontName=self.config.default_font,
            fontSize=size,
            leading=size * self.config.line_height,
            spaceAfter=size * 0.35,
            spaceBefore=size * 0.2 if heading else 0,
        )

    def _flow(self, container: _Node) -> list:
        result = []
        fragments: list[str] = []
        base = self._style(self.config.default_font_size)

        def flush() -> None:
            text = "".join(fragments).strip()
            fragments.clear()
            if text:
                result.append(Paragraph(text, base))

        for child in container.children:
            if isinstance(child, str):
                fragments.append(_inline(child))
                continue
            name = child.name
            if name in _IGNORED:
                continue
            if name in _BLOCKS:
                flush()
                result.extend(self._flow(child))
            elif name in _HEADINGS or name == "p":
                flush()
                text = _inline(child).strip()
                if name in _HEADINGS:
                    result.append(
                        Paragraph(
                            "<b>" + text + "</b>",
                            self._style(_HEADINGS[name], heading=True),
                        )
                    )
                elif text:
                    result.append(Paragraph(text, base))
            elif name == "hr":
                flush()
                result.append(
                    HRFlowable(
                        width="100%", thickness=0.75, spaceBefore=3, spaceAfter=6
                    )
                )
            elif name in ("ol", "ul"):
                flush()
                entries = [
                    ListItem(self._flow(item) or [Spacer(1, 1)])
                    for item in child.children
                    if isinstance(item, _Node) and item.name == "li"
                ]
                if entries:
                    result.append(
                        ListFlowable(
                            entries,
                            bulletType="1" if name == "ol" else "bullet",
                            start="1" if name == "ol" else "bullet",
                            leftIndent=18,
                        )
                    )
            else:
                fragments.append(_inline(child))
        flush()
        return result

    def _generate(self, html: str, options: PDFOptions) -> bytes:
        parser = _HTML()
        parser.feed(html)
        parser.close()
        page_size = _SIZES.get(options.get("format", "A4"), pagesizes.A4)
        if options.get("width") and options.get("height"):
            page_size = points(options["width"]), points(options["height"])
        elif options.get("landscape"):
            page_size = pagesizes.landscape(page_size)
        margins = options.get("margin", {})
        width, height = page_size
        top, bottom = (
            points(margins[key]) if key in margins else 72 for key in ("top", "bottom")
        )
        left, right = (
            points(margins[key]) if key in margins else 72 for key in ("left", "right")
        )
        if width <= left + right or height <= top + bottom:
            raise ValueError("PDF margins must leave space on the page.")
        output = BytesIO()
        document = SimpleDocTemplate(
            output,
            pagesize=page_size,
            topMargin=top,
            bottomMargin=bottom,
            leftMargin=left,
            rightMargin=right,
            pageCompression=1,
        )
        document.build(self._flow(parser.root) or [Spacer(1, 1)])
        return output.getvalue()

    async def from_html(self, html: str, options: PDFOptions | None = None) -> bytes:
        return await to_thread(self._generate, html, options or {})
