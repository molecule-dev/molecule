"""Chromium HTML rendering and PDFium page rasterization."""

from asyncio import timeout, to_thread
from collections.abc import Mapping
from dataclasses import dataclass
from io import BytesIO
from math import floor, isfinite
from threading import Lock as ThreadLock

import pypdfium2

from molecule_api.bonds.chromium import Chromium, ChromiumConfig
from molecule_api.bonds.pdf_document import LocalPDFDocument
from molecule_api.pdf import PDFOptions, RenderOptions

_PDFIUM_LOCK = ThreadLock()


@dataclass(frozen=True)
class ChromiumPDFConfig(ChromiumConfig):
    template_open_delimiter: str = "{{"
    template_close_delimiter: str = "}}"


def _print_options(options: PDFOptions) -> dict[str, object]:
    result: dict[str, object] = {"format": options.get("format", "A4")}
    values: Mapping[str, object] = options
    fields = {
        "landscape": "landscape",
        "margin": "margin",
        "headerTemplate": "header_template",
        "footerTemplate": "footer_template",
        "printBackground": "print_background",
        "width": "width",
        "height": "height",
        "pageRanges": "page_ranges",
        "scale": "scale",
    }
    result.update(
        {
            output: values[source]
            for source, output in fields.items()
            if source in options
        }
    )
    if result.get("header_template") or result.get("footer_template"):
        result["display_header_footer"] = True
    return result


def _images(data: bytes, options: RenderOptions) -> list[bytes]:
    dpi = options.get("dpi", 150)
    if not isfinite(dpi) or not 1 <= dpi <= 1200:
        raise ValueError("PDF rasterization DPI must be between 1 and 1200.")
    format = options.get("format", "png")
    quality = options.get("quality", 80)
    if format == "jpeg" and not 0 <= quality <= 100:
        raise ValueError("JPEG quality must be between 0 and 100.")
    with _PDFIUM_LOCK, pypdfium2.PdfDocument(data) as document:
        pages = options.get("pages", range(1, len(document) + 1))
        result = []
        for number in pages:
            if type(number) is not int or not 1 <= number <= len(document):
                continue
            page = document[number - 1]
            try:
                scale = dpi / 96
                width, height = (
                    max(1, floor(side * scale + 0.5)) for side in page.get_size()
                )
                bitmap = page.render(scale=scale)
                try:
                    # The browser provider rounds the pixel extent. PDFium rounds up.
                    image = bitmap.to_pil().crop((0, 0, width, height))
                    output = BytesIO()
                    if format == "jpeg":
                        image.convert("RGB").save(output, "JPEG", quality=quality)
                    else:
                        image.save(output, "PNG")
                    result.append(output.getvalue())
                finally:
                    bitmap.close()
            finally:
                page.close()
        return result


class ChromiumPDF(LocalPDFDocument):
    def __init__(self, config: ChromiumPDFConfig | None = None) -> None:
        self.config = config or ChromiumPDFConfig()
        super().__init__(
            open_delimiter=self.config.template_open_delimiter,
            close_delimiter=self.config.template_close_delimiter,
        )
        self._chromium = Chromium(self.config)

    async def close(self) -> None:
        await self._chromium.close()

    async def from_html(self, html: str, options: PDFOptions | None = None) -> bytes:
        async with self._chromium.page(java_script_enabled=True) as page:
            await page.set_content(html, wait_until="load")
            async with timeout(self.config.timeout_ms / 1000):
                await page.evaluate("document.fonts.ready.then(() => undefined)")
                return await page.pdf(**_print_options(options or {}))  # type: ignore[arg-type]

    async def to_images(
        self, pdf: bytes, options: RenderOptions | None = None
    ) -> list[bytes]:
        return await to_thread(_images, pdf, options or {})
