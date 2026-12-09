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
from uuid import uuid4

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


async def test_pdfjs_live_password_empty_page_and_unicode_metadata_contract(
    pdf_fixtures, run_original_provider
):
    pypdf = pytest.importorskip("pypdf")
    fixture = os.getenv("MOLECULE_TEST_PDFJS_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original PDF.js fixture is required")
    password = uuid4().hex
    writer = pypdf.PdfWriter(clone_from=BytesIO(pdf_fixtures[1]))
    writer.add_blank_page(width=144, height=144)
    writer.add_metadata(
        {
            "/Title": "\ufeff" + "x" * 1999 + "🙂 trailing\u00a0",
            "/Author": "\ufeff  Fixture author  \u00a0",
            "/Subject": "\ufeff\u00a0",
            "/Keywords": "Outside the projected metadata",
        }
    )
    writer.encrypt(password, algorithm="AES-256")
    output = BytesIO()
    writer.write(output)
    document = {"data": output.getvalue(), "password": password}
    reference = await run_original_provider(
        "bonds/document-text/pdfjs",
        """
        const input = () => ({data: new Uint8Array(Buffer.from(data.document,'base64')), password: data.password});
        const providerOptions = {maxPages: 2, maxTextChars: 6};
        const result = [
          await provider.createProvider().extract(input()),
          await provider.createProvider(providerOptions).extract(input(), {maxPages:null, includePages:null}),
          await provider.createProvider(providerOptions).extract(input(), {maxPages:1, includePages:false}),
        ];
        for (const opts of [{maxPages:0}, {maxPages:1.5}, {includePages:'false'}]) {
          try { await provider.createProvider().extract(input(), opts); }
          catch (error) { result.push(error.message); }
        }
        for (const password of [undefined, 'wrong']) {
          try { await provider.createProvider().extract({...input(), password}); }
          catch (error) { result.push(error.name === 'PasswordException'); }
        }
        process.stdout.write(JSON.stringify(result));
        """,
        {"document": b64encode(document["data"]).decode(), "password": password},
        fixtures=(fixture,),
    )
    reader = LocalPDFDocumentText()
    restricted = LocalPDFDocumentText(max_pages=2, max_text_chars=6)
    actual = [
        await reader.extract(document),
        await restricted.extract(document, {"maxPages": None, "includePages": None}),
        await restricted.extract(document, {"maxPages": 1, "includePages": False}),
    ]
    for options in ({"maxPages": 0}, {"maxPages": 1.5}, {"includePages": "false"}):
        with pytest.raises((TypeError, ValueError)) as invalid:
            await reader.extract(document, options)
        actual.append(str(invalid.value))
    for input_document in (
        {"data": document["data"]},
        {**document, "password": "wrong"},
    ):
        with pytest.raises(ValueError, match="valid password"):
            await reader.extract(input_document)
        actual.append(True)
    assert actual == reference
    assert actual[0]["pages"][-1] == {"pageNumber": 4, "text": ""}
    assert actual[0]["info"]["title"].encode("unicode_escape").endswith(b"\\ud83d")


async def test_pdfjs_extracts_cjk_with_local_character_maps(run_original_provider):
    canvas = pytest.importorskip("reportlab.pdfgen.canvas")
    pdfmetrics = pytest.importorskip("reportlab.pdfbase.pdfmetrics")
    cidfonts = pytest.importorskip("reportlab.pdfbase.cidfonts")
    fixture = os.getenv("MOLECULE_TEST_PDFJS_JS_DIR")
    if not fixture:
        pytest.skip("The pinned PDF.js fixture and local character maps are required")
    document = BytesIO()
    writer = canvas.Canvas(document)
    pdfmetrics.registerFont(cidfonts.UnicodeCIDFont("STSong-Light"))
    writer.setFont("STSong-Light", 14)
    writer.drawString(30, 670, "你好世界")
    writer.save()
    pdf = document.getvalue()
    reference = await run_original_provider(
        "bonds/document-text/pdfjs",
        """
        const input = {data: new Uint8Array(Buffer.from(data.pdf, 'base64'))};
        const result = await provider.createProvider().extract(input);
        process.stdout.write(JSON.stringify(result));
        """,
        {"pdf": b64encode(pdf).decode()},
        fixtures=(fixture,),
    )
    assert await LocalPDFDocumentText().extract({"data": pdf}) == reference
    assert reference["text"] == "你好世界"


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
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers.get("Authorization"), body))
            refused = body.get("options", {}).get("password") == "fixture-refused"
            self.send_response(429 if refused else 200)
            self.send_header("Content-Type", "application/json")
            if refused:
                self.send_header("Retry-After", "3")
            self.end_headers()
            response = (
                {
                    "error": "private PDF response",
                    "errorKey": "broker.error.rateLimited",
                }
                if refused
                else result
            )
            self.wfile.write(json.dumps(response).encode())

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


async def test_hosted_pdf_matches_typescript_on_the_same_receiver(hosted_receiver):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/document-text/molecule/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("The original hosted document text provider is required")
    endpoint, requests, _ = hosted_receiver
    key = uuid4().hex
    provider = MoleculeDocumentText(key, services_url=endpoint)
    options = {"maxPages": 2.0, "includePages": False}
    result = await provider.extract(
        {"data": b"PDF fixture", "password": "sample"}, options
    )
    errors = []
    for pdf, password in (
        (b"PDF fixture", "fixture-refused"),
        (b"", "sample"),
        (b"PDF fixture", "🙂" * 129),
    ):
        with pytest.raises(MoleculeServiceError) as failure:
            await provider.extract({"data": pdf, "password": password}, options)
        error = failure.value
        errors.append(
            [str(error), error.status, error.error_key, error.retry_after_seconds]
        )
    expected_requests = list(requests)
    requests.clear()
    script = """
        import { readFileSync } from 'node:fs';
        const { createProvider } = await import(process.argv[1]);
        const { endpoint, options } = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({ servicesUrl: endpoint });
        const input = Buffer.from('PDF fixture');
        const result = await provider.extract({ data: input, password: 'sample' }, options);
        const errors = [];
        for (const [data, password] of [
          [input, 'fixture-refused'], [Buffer.alloc(0), 'sample'], [input, '🙂'.repeat(129)],
        ]) {
          try { await provider.extract({ data, password }, options); }
          catch (error) {
            errors.push([error.message, error.status, error.errorKey, error.retryAfterSeconds ?? null]);
          }
        }
        process.stdout.write(JSON.stringify({ result, errors }));
    """
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "--eval",
        script,
        source.as_uri(),
        env={"PATH": os.environ.get("PATH", os.defpath), "MOLECULE_API_KEY": key},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = json.dumps({"endpoint": endpoint, "options": options}).encode()
    output, diagnostics = await asyncio.wait_for(process.communicate(payload), 15)
    assert process.returncode == 0, "The original document text fixture failed"
    messages = output + diagnostics + json.dumps(errors).encode()
    assert not any(
        secret in messages for secret in (key.encode(), b"private PDF response")
    )
    assert json.loads(output) == {"result": result, "errors": errors}
    assert [(path, body) for path, _, body in requests] == [
        (path, body) for path, _, body in expected_requests
    ]
    assert all(auth == f"Bearer {key}" for _, auth, _ in requests)


async def test_hosted_pdf_with_configured_key(pdf_fixtures):
    if not os.getenv("MOLECULE_API_KEY"):
        pytest.skip("MOLECULE_API_KEY is not configured")
    result = await MoleculeDocumentText().extract({"data": pdf_fixtures[0]})
    assert "TOTAL 42.00 EUR" in result["text"]
