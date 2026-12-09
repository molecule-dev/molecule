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


async def test_pdfkit_matches_original_document_contract(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_BROWSER_JS_DIR")
    if not fixture:
        pytest.skip("Pinned PDFKit and PDF-Lib fixtures are required")
    pytest.importorskip("reportlab")
    from molecule_api.bonds.pdfkit_pdf import PDFKitConfig, PDFKitPDF

    html = "<h1>Fixture report</h1><p>Welcome [[person.name]]</p>"
    variables = {"person": {"name": "<Ada &amp; Lee>"}}
    options = {
        "format": "A5",
        "landscape": True,
        "margin": {"top": "0.5in", "left": "2cm"},
    }
    input_metadata = {"/Title": "Source", "/Author": "Fixture", "/Subject": "Reports"}
    writer = pypdf.PdfWriter()
    writer.add_blank_page(216, 288)
    writer.add_metadata(input_metadata)
    document = BytesIO()
    writer.write(document)
    external_bytes = document.getvalue()
    result = await run_original_provider(
        "bonds/pdf/pdfkit",
        """
        const pdf = provider.createProvider({templateOpenDelimiter:'[[',templateCloseDelimiter:']]'});
        const original = Buffer.from(data.external,'base64');
        const report = await pdf.fromTemplate(data.html,data.variables,data.options);
        const merged = await pdf.merge([report,original]);
        const stamped = await pdf.addWatermark(merged,'Internal copy',{fontSize:18,rotation:0,opacity:0.2});
        const {title,author,subject} = await pdf.getMetadata(original);
        process.stdout.write(JSON.stringify({stamped:stamped.toString('base64'),
          pages:await pdf.getPageCount(stamped),metadata:{title,author,subject}}));
        """,
        {
            "html": html,
            "variables": variables,
            "options": options,
            "external": base64.b64encode(external_bytes).decode(),
        },
        fixtures=(fixture,),
    )
    pdf = PDFKitPDF(
        PDFKitConfig(template_open_delimiter="[[", template_close_delimiter="]]")
    )
    report = await pdf.from_template(html, variables, options)
    merged = await pdf.merge([report, external_bytes])
    stamped = await pdf.add_watermark(
        merged, "Internal copy", {"fontSize": 18, "rotation": 0, "opacity": 0.2}
    )
    assert await pdf.get_page_count(stamped) == result["pages"] == 2
    expected = reader(base64.b64decode(result["stamped"]))
    for page, original in zip(reader(stamped).pages, expected.pages, strict=True):
        assert tuple(page.mediabox) == pytest.approx(tuple(original.mediabox), abs=0.01)
        assert page.extract_text().split() == original.extract_text().split()
    metadata = await pdf.get_metadata(external_bytes)
    assert {key: metadata[key] for key in result["metadata"]} == result["metadata"]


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
                whole,
                {"dpi": 36, "pages": [2, 0, 1, 3], "format": "jpeg", "quality": 75},
            )
            assert len(output) == 2
            with image.open(BytesIO(output[0])) as raster:
                assert raster.format == "JPEG" and raster.size == (223, 316)
                assert len(raster.getcolors(100_000)) > 1
            await configured.from_html(
                f'<head><link rel="stylesheet" href="{url}"></head><p>Owned local stylesheet</p>'
            )
            assert requests == ["/render.css"]
        finally:
            await base.close()
            await configured.close()
            server.shutdown()
            worker.join()


async def test_chromium_pdf_matches_original_output_contract(run_original_provider):
    fixtures = os.getenv("MOLECULE_TEST_BROWSER_JS_DIR")
    binary = os.getenv("MOLECULE_TEST_CHROMIUM_PATH")
    if not fixtures or not binary:
        pytest.skip("The pinned Puppeteer and Chromium fixtures are required")
    pytest.importorskip("playwright")
    pytest.importorskip("pypdfium2")
    image = pytest.importorskip("PIL.Image")
    from molecule_api.bonds.chromium_pdf import ChromiumPDF, ChromiumPDFConfig

    html = """<!doctype html>
    <body style="background:#f65">
    <h1>[[document.title]]</h1><p id="caption"></p>
    <script>document.getElementById('caption').textContent = 'Script included';</script>
    <p style="break-before:page">Second page</p>
    </body>"""
    variables = {"document": {"title": "<Reference & contract>"}}
    options = {
        "format": "A5",
        "landscape": True,
        "printBackground": True,
        "margin": {"top": "1.2cm", "bottom": "1.2cm"},
        "headerTemplate": '<span style="font-size:10pt">Receipt header</span>',
        "footerTemplate": '<span style="font-size:10pt">Page <span class="pageNumber"></span></span>',
    }
    raster = {"dpi": 36, "pages": [2, 0, 1, 50]}
    reference = await run_original_provider(
        "bonds/pdf/puppeteer",
        """
        const subject = provider.createProvider({
          executablePath: data.binary, reuseBrowser: false,
          templateOpenDelimiter: '[[', templateCloseDelimiter: ']]',
        });
        const bytes = await subject.fromTemplate(data.html, data.variables, data.options);
        const page = await subject.fromTemplate(
          data.html, data.variables, {...data.options, pageRanges: '2'},
        );
        const images = (await subject.toImages(bytes, data.raster)).map(image=>image.toString('base64'));
        const jpeg = await subject.toImages(bytes,{...data.raster,format:'jpeg',quality:85,pages:[1]});
        process.stdout.write(JSON.stringify({
          full: bytes.toString('base64'), page: page.toString('base64'), images,
          jpeg:jpeg[0].toString('base64'),
        }));
        """,
        {
            "binary": binary,
            "html": html,
            "variables": variables,
            "options": options,
            "raster": raster,
        },
        fixtures=(fixtures,),
    )
    provider = ChromiumPDF(
        ChromiumPDFConfig(
            executable_path=binary,
            template_open_delimiter="[[",
            template_close_delimiter="]]",
        ),
    )
    try:
        document = await provider.from_template(html, variables, options)
        page = await provider.from_template(
            html, variables, {**options, "pageRanges": "2"}
        )
        for rendered, key in [(document, "full"), (page, "page")]:
            expected = list(reader(base64.b64decode(reference[key])).pages)
            actual = list(reader(rendered).pages)
            assert len(actual) == len(expected)
            for actual_page, expected_page in zip(actual, expected, strict=True):
                assert tuple(actual_page.mediabox) == tuple(expected_page.mediabox)
                assert (
                    actual_page.extract_text().split()
                    == expected_page.extract_text().split()
                )
        assert "Script included" in reader(document).pages[0].extract_text()
        output = await provider.to_images(document, raster)
        assert len(output) == len(reference["images"]) == 2
        for encoded, actual in zip(reference["images"], output, strict=True):
            with (
                image.open(BytesIO(base64.b64decode(encoded))) as expected,
                image.open(BytesIO(actual)) as rendered,
            ):
                assert rendered.size == expected.size
                assert len(expected.getcolors(100_000)) > 1
                assert len(rendered.getcolors(100_000)) > 1
                assert expected.convert("RGB").getpixel((10, 40)) == rendered.convert(
                    "RGB"
                ).getpixel((10, 40))
        [jpeg] = await provider.to_images(
            document, {**raster, "format": "jpeg", "quality": 85, "pages": [1]}
        )
        with (
            image.open(BytesIO(base64.b64decode(reference["jpeg"]))) as expected,
            image.open(BytesIO(jpeg)) as actual,
        ):
            assert expected.format == actual.format == "JPEG"
            assert expected.size == actual.size
            assert len(expected.getcolors(100_000)) > 1
    finally:
        await provider.close()


async def test_molecule_pdf_matches_original_loopback(
    hosted_pdf, run_original_provider
):
    fixtures = os.getenv("MOLECULE_TEST_BROWSER_JS_DIR")
    if not fixtures:
        pytest.skip("The pinned pdf-lib fixture is required")
    from molecule_api.bonds.molecule_pdf import MoleculePDF

    services, requests, sample = hosted_pdf
    reference = await run_original_provider(
        "bonds/pdf/molecule",
        """
        const subject = new provider.MoleculePdfProvider({
          apiKey: 'pdf-fixture', servicesUrl: data.services,
        });
        const pdf = Buffer.from(data.paper, 'base64');
        const result = {};
        result.render = await subject.render('<p>Receipt</p>', {format: 'A5'});
        result.html = (await subject.fromHTML('<p>Receipt</p>')).toString('base64');
        result.merge = (await subject.merge([pdf, pdf])).toString('base64');
        result.stamp = (await subject.addWatermark(pdf, 'Approved', {opacity: 0.2})).toString('base64');
        result.metadata = await subject.getMetadata(pdf);
        result.count = await subject.getPageCount(pdf);
        result.errors = [];
        for (const action of [
          () => subject.fromHTML(''),
          () => subject.fromHTML('refused'),
          () => subject.fromTemplate('fixture', {}),
          () => subject.merge([pdf, ...Array(20).fill(pdf)]),
          () => subject.addWatermark(pdf, '😀'.repeat(101)),
        ]) {
          try { await action() }
          catch (error) { result.errors.push([error.status, error.errorKey]); }
        }
        process.stdout.write(JSON.stringify(result));
        """,
        {"services": services, "paper": base64.b64encode(sample).decode()},
        fixtures=(fixtures,),
    )
    original_requests = requests.copy()
    requests.clear()
    provider = MoleculePDF(api_key="pdf-fixture", services_url=services)
    assert (
        await provider.render("<p>Receipt</p>", {"format": "A5"}) == reference["render"]
    )
    assert await provider.from_html("<p>Receipt</p>") == base64.b64decode(
        reference["html"]
    )
    assert await provider.merge([sample, sample]) == base64.b64decode(
        reference["merge"]
    )
    assert await provider.add_watermark(
        sample, "Approved", {"opacity": 0.2}
    ) == base64.b64decode(reference["stamp"])
    assert await provider.get_metadata(sample) == reference["metadata"]
    assert await provider.get_page_count(sample) == reference["count"]
    for operation, (status, key) in zip(
        [
            provider.from_html(""),
            provider.from_html("refused"),
            provider.from_template("fixture", {}),
            provider.merge([sample] * 21),
            provider.add_watermark(sample, "😀" * 101),
        ],
        reference["errors"],
        strict=True,
    ):
        with pytest.raises(MoleculeServiceError) as caught:
            await operation
        assert (caught.value.status, caught.value.error_key) == (status, key)
    assert requests == original_requests
