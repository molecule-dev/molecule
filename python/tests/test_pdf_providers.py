"""Programmatic and Chromium PDF rendering, plus hosted PDF wire tests."""

import base64
import json
import os
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.pdf import PDFs

pypdf = pytest.importorskip("pypdf")


def reader(data):
    return pypdf.PdfReader(BytesIO(data))


async def test_pdf_dispatch_reportlab_layout_merge_watermark_and_metadata():
    pytest.importorskip("reportlab")
    from molecule_api.bonds.pdfkit_pdf import PDFKitConfig, PDFKitPDF

    scope = PDFs(BondRegistry())
    with pytest.raises(LookupError, match="PDF provider not configured"):
        await scope.get_page_count(b"pdf")
    configured = PDFKitPDF(
        PDFKitConfig(template_open_delimiter="[[", template_close_delimiter="]]")
    )
    scope.set_provider(configured)
    assert scope.has_provider() and scope.get_provider() is configured
    document = await scope.from_template(
        "<h1>Fixture report</h1><p>Welcome [[user.name]]</p><ul><li>One</li><li>Two</li></ul>",
        {"user": {"name": "<Ada & Lee>"}},
        {"format": "A5", "landscape": True, "margin": {"top": "0.5in", "left": "2cm"}},
    )
    page = reader(document).pages[0]
    text = page.extract_text()
    assert (
        "Fixture report" in text
        and "Welcome <Ada & Lee>" in text
        and "One" in text
        and "Two" in text
    )
    assert float(page.mediabox.width) > float(page.mediabox.height)
    tiny = await scope.from_html(
        "<p>Second report</p>",
        {"width": "3in", "height": "4in", "margin": {"left": "1cm"}},
    )
    box = reader(tiny).pages[0].mediabox
    assert (float(box.width), float(box.height)) == (216, 288)
    combined = await scope.merge([document, tiny])
    assert await scope.get_page_count(combined) == 2
    assert (await scope.get_metadata(document))["pageCount"] == 1
    assert (await scope.get_metadata(document))["creationDate"].tzinfo is not None
    stamped = await scope.add_watermark(
        combined,
        "Internal copy",
        {"fontSize": 18, "rotation": 0, "color": "#123456", "opacity": 0.2},
    )
    assert all("Internal copy" in page.extract_text() for page in reader(stamped).pages)
    with pytest.raises(NotImplementedError, match="image rendering"):
        await scope.to_images(stamped)


@pytest.fixture
def hosted_pdf():
    seen = []
    writer = pypdf.PdfWriter()
    writer.add_blank_page(144, 216)
    writer.add_metadata({"/Title": "Fixture PDF", "/Author": "Molecule tests"})
    target = BytesIO()
    writer.write(target)
    document = target.getvalue()

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append(
                (
                    self.path,
                    self.headers.get("Authorization") == "Bearer pdf-fixture",
                    request,
                )
            )
            if request.get("html") == "refused":
                status, result = (
                    429,
                    {
                        "errorKey": "broker.error.rateLimited",
                        "error": "private upstream text",
                    },
                )
            else:
                status, result = (
                    200,
                    {
                        "data": base64.b64encode(document).decode(),
                        "mimeType": "application/pdf",
                        "pageCount": 1,
                        "bytes": len(document),
                    },
                )
            body = json.dumps(result).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Retry-After", "5")
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/services/", seen, document
        finally:
            server.shutdown()
            worker.join()


async def test_molecule_pdf_hosted_paths_limits_refusal_and_local_metadata(hosted_pdf):
    from molecule_api.bonds.molecule_pdf import MoleculePDF

    url, seen, sample = hosted_pdf
    service = MoleculePDF(api_key="pdf-fixture", services_url=url)
    assert await service.from_html("<h1>Document</h1>", {"landscape": True}) == sample
    assert await service.merge([sample, sample]) == sample
    assert await service.add_watermark(sample, "Approved", {"rotation": 1}) == sample
    assert await service.get_page_count(sample) == 1
    assert await service.get_metadata(sample) == {
        "pageCount": 1,
        "title": "Fixture PDF",
        "author": "Molecule tests",
    }
    assert seen[0] == (
        "/services/pdf/from-html",
        True,
        {"html": "<h1>Document</h1>", "options": {"landscape": True}},
    )
    assert (
        seen[1][0:2] == ("/services/pdf/merge", True) and len(seen[1][2]["pdfs"]) == 2
    )
    assert (
        seen[2][0:2] == ("/services/pdf/watermark", True)
        and seen[2][2]["text"] == "Approved"
    )
    for awaitable, status in (
        (service.from_html(""), 400),
        (service.merge([sample] * 21), 413),
        (service.add_watermark(sample, "😀" * 101), 400),
        (service.from_template("fixture", {}), 400),
    ):
        with pytest.raises(MoleculeServiceError) as error:
            await awaitable
        assert error.value.status == status
    assert len(seen) == 3
    with pytest.raises(MoleculeServiceError) as rate:
        await service.from_html("refused")
    assert (
        rate.value.status == 429 and rate.value.error_key == "broker.error.rateLimited"
    )
    assert rate.value.retry_after_seconds == 5 and "private upstream" not in str(
        rate.value
    )


async def test_chromium_pdf_page_ranges_rasterization_and_private_asset_policy():
    binary = (
        os.getenv("MOLECULE_TEST_CHROMIUM_PATH")
        or shutil.which("chromium")
        or shutil.which("google-chrome")
    )
    if not binary and os.getenv("MOLECULE_TEST_CHROMIUM") != "1":
        pytest.skip("A local Chromium executable is required")
    pytest.importorskip("playwright")
    pytest.importorskip("pypdfium2")
    image = pytest.importorskip("PIL.Image")
    from molecule_api.bonds.chromium_pdf import ChromiumPDF, ChromiumPDFConfig

    requests = []

    class Asset(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            requests.append(self.path)
            body = b"p { font-size: 28pt; }"
            self.send_response(200)
            self.send_header("Content-Type", "text/css")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Asset) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        url = f"http://127.0.0.1:{server.server_port}/render.css"
        base = ChromiumPDF(ChromiumPDFConfig(executable_path=binary))
        configured = ChromiumPDF(
            ChromiumPDFConfig(
                executable_path=binary, allow_private_networks=True, reuse_browser=False
            )
        )
        try:
            html = f'<html><head><link rel="stylesheet" href="{url}"></head><body><p>First page</p><p style="break-before: page">{{{{ line }}}}</p></body></html>'
            whole = await base.from_template(
                html,
                {"line": "Second page <content>"},
                {"printBackground": True, "format": "A4"},
            )
            assert await base.get_page_count(whole) == 2 and requests == []
            narrowed = await base.from_template(
                html,
                {"line": "Second page <content>"},
                {"pageRanges": "2", "format": "A4"},
            )
            page = reader(narrowed).pages[0]
            assert (
                "First page" not in page.extract_text()
                and "Second page <content>" in page.extract_text()
            )
            output = await base.to_images(
                whole, {"dpi": 36, "pages": [2, 1], "format": "jpeg", "quality": 75}
            )
            assert len(output) == 2
            with image.open(BytesIO(output[0])) as raster:
                assert (
                    raster.format == "JPEG"
                    and raster.width > 290
                    and raster.height > 410
                )
            await configured.from_html(
                f'<head><link rel="stylesheet" href="{url}"></head><p>Owned local stylesheet</p>'
            )
            assert requests == ["/render.css"]
        finally:
            await base.close()
            await configured.close()
            server.shutdown()
            worker.join()
