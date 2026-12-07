"""Document extraction contracts with the original PDF fixtures."""

import asyncio
import json
import os
import shutil
import subprocess
import threading
from base64 import b64decode, b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.pdf_document_text import (
    DOCUMENT_TEXT_SERVICE_LIMITS,
    LocalPDFDocumentText,
    MoleculeDocumentText,
)
from molecule_api.document_text import DocumentText

_ORIGINAL = (
    Path(__file__).resolve().parents[2] / "packages/api/bonds/document-text/pdfjs/src"
)


@pytest.fixture
def pdf_fixtures():
    node = shutil.which("node")
    if node is None or not (_ORIGINAL / "__tests__/fixture.ts").is_file():
        pytest.skip("Original PDF fixtures need Node and the Molecule repository")
    source = """
        const { invoicePdfBytes, pagedPdfBytes } = await import(process.argv[1])
        console.log(JSON.stringify([invoicePdfBytes(), pagedPdfBytes(3)].map(
          bytes => Buffer.from(bytes).toString('base64')
        )))
    """
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            source,
            (_ORIGINAL / "__tests__/fixture.ts").as_uri(),
        ],
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    return tuple(map(b64decode, json.loads(result.stdout)))


async def test_original_pdfjs_fixture_including_bounds_and_metadata(pdf_fixtures):
    pytest.importorskip("pypdf")
    js_root = os.getenv("MOLECULE_TEST_PDFJS_JS_DIR")
    node = shutil.which("node")
    if not js_root or not node:
        pytest.skip("The original PDF.js dependency is unavailable")
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { registerHooks } from 'node:module'
            import { pathToFileURL } from 'node:url'
            import { readFileSync } from 'node:fs'
            const dependencyRoot = pathToFileURL(process.argv[2] + '/package.json').href
            registerHooks({ resolve(specifier, context, next) {
              return next(specifier, specifier === 'unpdf' ? {...context, parentURL: dependencyRoot} : context)
            }})
            const { createProvider } = await import(process.argv[1])
            const [invoice, pages] = JSON.parse(readFileSync(0, 'utf8'))
            const input = encoded => ({ data: new Uint8Array(Buffer.from(encoded, 'base64')) })
            const reader = createProvider()
            console.log(JSON.stringify([
              await reader.extract(input(invoice)),
              await reader.extract(input(pages), {maxPages: 2}),
              await createProvider({maxTextChars: 5}).extract(input(pages), {includePages: false}),
            ]))
            """,
            (_ORIGINAL / "provider.ts").as_uri(),
            js_root,
        ],
        input=json.dumps([b64encode(fixture).decode() for fixture in pdf_fixtures]),
        text=True,
        capture_output=True,
        check=False,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    invoice, pages = pdf_fixtures
    local = LocalPDFDocumentText()
    assert [
        await local.extract({"data": invoice}),
        await local.extract({"data": pages}, {"maxPages": 2}),
        await LocalPDFDocumentText(max_text_chars=5).extract(
            {"data": pages},
            {"includePages": False},
        ),
    ] == json.loads(result.stdout)


async def test_pdf_password_and_registry_contract(pdf_fixtures):
    pypdf = pytest.importorskip("pypdf")
    _, pages = pdf_fixtures
    writer = pypdf.PdfWriter(clone_from=BytesIO(pages))
    writer.encrypt("fixture-password", algorithm="AES-256")
    output = BytesIO()
    writer.write(output)
    encrypted = output.getvalue()
    service = DocumentText(BondRegistry())
    with pytest.raises(LookupError, match="document text provider"):
        await service.extract({"data": encrypted})
    service.set_provider(LocalPDFDocumentText())
    assert service.has_provider()
    with pytest.raises(ValueError, match="valid password"):
        await service.extract({"data": encrypted, "password": "wrong"})
    result = await service.extract(
        {"data": encrypted, "password": "fixture-password"},
        {"maxPages": 1},
    )
    assert (
        result["text"] == "Page 1"
        and result["pageCount"] == 3
        and result["pagesOmitted"] == 2
    )
    with pytest.raises(ValueError, match="maxPages"):
        await service.extract({"data": pages}, {"maxPages": 501})


@pytest.fixture
def hosted_receiver():
    requests = []
    result = {
        "text": "Page 1",
        "pageCount": 1,
        "truncated": False,
        "pagesOmitted": 1,
        "pages": [],
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            requests.append(
                (
                    self.path,
                    self.headers.get("Authorization"),
                    json.loads(self.rfile.read(int(self.headers["Content-Length"]))),
                )
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(result).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield (
                f"http://127.0.0.1:{server.server_port}/api/v1/services",
                requests,
                result,
            )
        finally:
            server.shutdown()
            thread.join()


async def test_hosted_pdf_wire_contract_and_local_refusals(hosted_receiver):
    origin, requests, result = hosted_receiver
    provider = MoleculeDocumentText("fixture-pdf-key", services_url=origin)
    assert (
        await provider.extract(
            {"data": b"pdf bytes", "password": "fixture-password"},
            {"maxPages": 1, "includePages": False},
        )
        == result
    )
    assert requests == [
        (
            "/api/v1/services/pdf/to-text",
            "Bearer fixture-pdf-key",
            {
                "pdf": b64encode(b"pdf bytes").decode(),
                "options": {
                    "password": "fixture-password",
                    "maxPages": 1,
                    "includePages": False,
                },
            },
        ),
    ]
    with pytest.raises(MoleculeServiceError) as empty:
        await provider.extract({"data": b""})
    assert empty.value.status == 400
    with pytest.raises(MoleculeServiceError) as oversized:
        await provider.extract(
            {"data": b"0" * (DOCUMENT_TEXT_SERVICE_LIMITS["maxPdfBytes"] + 1)}
        )
    assert oversized.value.status == 413
    assert len(requests) == 1


async def test_hosted_pdf_with_configured_key(pdf_fixtures):
    if not os.getenv("MOLECULE_API_KEY"):
        pytest.skip("MOLECULE_API_KEY is not configured")
    result = await MoleculeDocumentText().extract({"data": pdf_fixtures[0]})
    assert "TOTAL 42.00 EUR" in result["text"]
