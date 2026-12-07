"""Chromium HTML rendering and PDFium page rasterization."""

import os
import shutil
from asyncio import Lock, timeout, to_thread
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from io import BytesIO
from threading import Lock as ThreadLock
from urllib.parse import urlsplit

import httpcore
import pypdfium2
from playwright.async_api import (
    Browser,
    Playwright,
    Route,
    async_playwright,
)
from playwright.async_api import (
    Error as PlaywrightError,
)

from molecule_api.bonds.pdf_document import LocalPDFDocument
from molecule_api.bonds.public_network import PublicAddressError, PublicNetwork
from molecule_api.pdf import PDFOptions, RenderOptions

_OFFLINE_SCHEMES = {"data", "blob", "about"}
_RENDER_HEADERS = {
    "content-type",
    "content-encoding",
    "location",
    "access-control-allow-origin",
}
_MAX_RESOURCE_BYTES = 8 * 1024 * 1024
_PDFIUM_LOCK = ThreadLock()


@dataclass(frozen=True)
class ChromiumPDFConfig:
    executable_path: str | None = None
    headless: bool = True
    launch_args: tuple[str, ...] = ()
    timeout_ms: float = 30_000
    reuse_browser: bool = True
    allow_private_networks: bool = False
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
    if "header_template" in result or "footer_template" in result:
        result["display_header_footer"] = True
    return result


async def _asset(
    route: Route, pool: httpcore.AsyncConnectionPool, timeout_seconds: float
) -> None:
    try:
        parsed = urlsplit(route.request.url)
        if parsed.scheme in _OFFLINE_SCHEMES:
            await route.continue_()
            return
        if (
            parsed.scheme not in {"http", "https"}
            or parsed.username
            or route.request.method not in {"GET", "HEAD"}
        ):
            await route.abort("blockedbyclient")
            return
        async with (
            timeout(timeout_seconds),
            pool.stream(
                route.request.method,
                route.request.url,
                headers={"accept-encoding": "identity"},
            ) as upstream,
        ):
            body = bytearray()
            async for chunk in upstream.aiter_stream():
                if len(body) + len(chunk) > _MAX_RESOURCE_BYTES:
                    await route.abort("blockedbyclient")
                    return
                body.extend(chunk)
            headers = {
                name.decode().lower(): value.decode("latin-1")
                for name, value in upstream.headers
                if name.decode().lower() in _RENDER_HEADERS
            }
            await route.fulfill(
                status=upstream.status, headers=headers, body=bytes(body)
            )
    except (
        TimeoutError,
        OSError,
        httpcore.NetworkError,
        httpcore.ProtocolError,
        PublicAddressError,
        ValueError,
        PlaywrightError,
    ):
        with suppress(PlaywrightError):
            await route.abort("blockedbyclient")


def _images(data: bytes, options: RenderOptions) -> list[bytes]:
    dpi = options.get("dpi", 150)
    if not 1 <= dpi <= 1200:
        raise ValueError("PDF rasterization DPI must be between 1 and 1200.")
    format = options.get("format", "png")
    quality = options.get("quality", 80)
    if not 1 <= quality <= 100:
        raise ValueError("JPEG quality must be between 1 and 100.")
    with _PDFIUM_LOCK, pypdfium2.PdfDocument(data) as document:
        pages = options.get("pages", range(1, len(document) + 1))
        result = []
        for number in pages:
            if type(number) is not int or not 1 <= number <= len(document):
                raise ValueError("A requested PDF page is outside the document.")
            page = document[number - 1]
            try:
                bitmap = page.render(scale=dpi / 72)
                try:
                    image = bitmap.to_pil()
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
        self._lock = Lock()
        self._playwright: Playwright | None = None
        self._cached: Browser | None = None

    async def _open(self) -> tuple[Playwright, Browser]:
        executable = (
            self.config.executable_path
            or os.getenv("CHROMIUM_EXECUTABLE_PATH")
            or shutil.which("chromium")
            or shutil.which("google-chrome")
        )
        runner = await async_playwright().start()
        try:
            browser = await runner.chromium.launch(
                executable_path=executable,
                headless=self.config.headless,
                timeout=self.config.timeout_ms,
                args=[
                    *self.config.launch_args,
                    "--disable-background-networking",
                    "--proxy-server=http://127.0.0.1:9",
                    "--proxy-bypass-list=<-loopback>",
                ],
            )
        except BaseException:
            await runner.stop()
            raise
        return runner, browser

    @asynccontextmanager
    async def _browser(self) -> AsyncIterator[Browser]:
        if not self.config.reuse_browser:
            runner, browser = await self._open()
            try:
                yield browser
            finally:
                try:
                    await browser.close()
                finally:
                    await runner.stop()
            return
        async with self._lock:
            if self._cached is None or not self._cached.is_connected():
                await self._close()
                self._playwright, self._cached = await self._open()
            browser = self._cached
        yield browser

    async def _close(self) -> None:
        browser, runner = self._cached, self._playwright
        self._cached = self._playwright = None
        try:
            if browser is not None:
                await browser.close()
        finally:
            if runner is not None:
                await runner.stop()

    async def close(self) -> None:
        async with self._lock:
            await self._close()

    async def from_html(self, html: str, options: PDFOptions | None = None) -> bytes:
        async with self._browser() as browser:
            session = await browser.new_context(
                java_script_enabled=False,
                service_workers="block",
                accept_downloads=False,
            )
            try:
                await session.route_web_socket(
                    "**/*", lambda websocket: websocket.close()
                )
                async with httpcore.AsyncConnectionPool(
                    network_backend=None
                    if self.config.allow_private_networks
                    else PublicNetwork(),
                    max_connections=12,
                    max_keepalive_connections=0,
                ) as network:

                    async def intercept(route: Route) -> None:
                        await _asset(route, network, self.config.timeout_ms / 1000)

                    await session.route("**/*", intercept)
                    page = await session.new_page()
                    await page.set_content(
                        html, wait_until="load", timeout=self.config.timeout_ms
                    )
                    async with timeout(self.config.timeout_ms / 1000):
                        return await page.pdf(**_print_options(options or {}))  # type: ignore[arg-type]
            finally:
                await session.close()

    async def to_images(
        self, pdf: bytes, options: RenderOptions | None = None
    ) -> list[bytes]:
        return await to_thread(_images, pdf, options or {})
