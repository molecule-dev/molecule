"""Native OCR, hosted OCR wire formats, and a stubbed TeleOCR model server."""

import asyncio
import gzip
import io
import json
import os
import shutil
import subprocess
import threading
from base64 import b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

import pytest
from molecule_api.ai import AI
from molecule_api.bond import BondRegistry
from molecule_api.bonds.local_ai import LocalAI
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.ocr_transports import MoleculeOCR, TesseractOCR, TextractOCR
from molecule_api.bonds.teleocr_tables import convert_otsl_to_html, format_formula
from molecule_api.bonds.vision_ocr import (
    DEFAULT_TELEOCR_MODEL,
    LlmOCR,
    OcrModelError,
    TeleOCR,
    TeleOcrTruncatedError,
)
from molecule_api.ocr import OCR


def test_teleocr_tables_and_formula_match_original_typescript():
    node = shutil.which("node")
    original = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ocr/teleocr/src/otsl.ts"
    )
    if not node or not original.is_file():
        pytest.skip("Node and the original TeleOCR helpers are required")
    tables = [
        '<fcel>First & "quoted"<lcel><nl><fcel>Second<ecel><nl>',
        "<fcel>Top<lcel><nl><ucel><xcel><nl>",
        "<table><tr><td>Existing</td></tr></table>",
        "",
    ]
    formulas = [r"  \[ x^2 \]  ", " y=z ", "$x$", "$$a+b$$"]
    response = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs'
            const { convertOtslToHtml, formatFormula } = await import(process.argv[1])
            const { tables, formulas } = JSON.parse(readFileSync(0, 'utf8'))
            console.log(JSON.stringify([tables.map(convertOtslToHtml), formulas.map(formatFormula)]))
            """,
            original.as_uri(),
        ],
        input=json.dumps({"tables": tables, "formulas": formulas}),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert [
        [convert_otsl_to_html(table) for table in tables],
        [format_formula(formula) for formula in formulas],
    ] == json.loads(response.stdout)
    assert (
        convert_otsl_to_html(
            "<table><section>Outside the table vocabulary</section></table>"
        )
        == ""
    )
    assert (
        convert_otsl_to_html("<fcel>A < B & C<nl>")
        == "<table><tr><td>A &lt; B &amp; C</td></tr></table>"
    )


@pytest.fixture
def png():
    image = pytest.importorskip("PIL.Image")
    draw = pytest.importorskip("PIL.ImageDraw")
    font = pytest.importorskip("PIL.ImageFont")
    picture = image.new("RGB", (520, 180), "white")
    draw.Draw(picture).text(
        (32, 55),
        "MOLECULE OCR 42",
        fill="black",
        font=font.load_default(size=42),
    )
    encoded = io.BytesIO()
    picture.save(encoded, format="PNG")
    return {"mimeType": "image/png", "data": encoded.getvalue()}


async def test_native_tesseract_extracts_real_image_and_supports_disposal(png):
    executable = shutil.which("tesseract")
    if executable is None:
        pytest.skip("The native Tesseract engine is unavailable")
    registry, unrelated = BondRegistry(), BondRegistry()
    ocr = OCR(registry)
    with pytest.raises(LookupError, match="Bond an OCR provider"):
        await ocr.recognize(png)
    engine = TesseractOCR(executable=executable)
    ocr.set_provider(engine)
    assert ocr.has_provider() and not OCR(unrelated).has_provider()
    result = await ocr.recognize(png, {"language": "eng"})
    assert result["text"].strip() == "MOLECULE OCR 42"
    assert result["pages"][0]["pageNumber"] == 1
    assert 0.8 < result["pages"][0]["confidence"] <= 1
    with pytest.raises(ValueError, match="traineddata code"):
        await ocr.recognize(png, {"language": "../eng"})
    await engine.dispose()
    assert (await engine.recognize(png))["text"] == result["text"]


@pytest.fixture
def english_traineddata():
    executable = shutil.which("tesseract")
    if executable is None:
        pytest.skip("The native Tesseract engine is unavailable")
    listed = subprocess.run(
        [executable, "--list-langs"],
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    if listed.returncode or '"' not in listed.stdout:
        pytest.skip("Tesseract did not report its installed traineddata directory")
    path = Path(listed.stdout.split('"')[1]) / "eng.traineddata"
    if not path.is_file():
        pytest.skip("The native Tesseract English model is unavailable")
    return executable, path.read_bytes()


async def test_tesseract_native_matches_original_wasm(
    png, english_traineddata, tmp_path, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_OCR_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Tesseract.js fixture is required")
    executable, traineddata = english_traineddata
    models = tmp_path / "models"
    models.mkdir()
    (models / "eng.traineddata").write_bytes(traineddata)
    cache = tmp_path / "wasm-cache"
    cache.mkdir()
    reference = await run_original_provider(
        "bonds/ocr/tesseract",
        """
        const engine = provider.createProvider({langPath: data.models, cachePath: data.cache, gzip: false});
        const image = {data: Buffer.from(data.image, 'base64'), mimeType: 'image/png'};
        const results = [];
        try {
          results.push(await engine.recognize(image));
          results.push(await engine.recognize(image, {language: 'eng'}));
          await engine.dispose();
          results.push(await engine.recognize(image));
          try { await engine.recognize(image, {language: '../eng'}); }
          catch (error) { results.push(error.message.includes('traineddata code')); }
        } finally { await engine.dispose(); }
        process.stdout.write(JSON.stringify(results));
        """,
        {
            "models": str(models),
            "cache": str(cache),
            "image": b64encode(png["data"]).decode(),
        },
        fixtures=(fixture,),
    )
    engine = TesseractOCR(executable=executable, cache_path=str(models))
    try:
        results = [
            await engine.recognize(png),
            await engine.recognize(png, {"language": "eng"}),
        ]
        await engine.dispose()
        results.append(await engine.recognize(png))
        with pytest.raises(ValueError, match="traineddata code"):
            await engine.recognize(png, {"language": "../eng"})
    finally:
        await engine.dispose()

    assert reference[-1] is True
    for actual, original in zip(results, reference[:-1], strict=True):
        assert actual["text"] == original["text"] == "MOLECULE OCR 42\n"
        page, original_page = actual["pages"][0], original["pages"][0]
        assert page["pageNumber"] == original_page["pageNumber"] == 1
        assert page["text"] == original_page["text"]
        # Native and WASM builds round the engine score to percentage points.
        assert (
            abs(
                round(page["confidence"] * 100)
                - round(original_page["confidence"] * 100)
            )
            <= 1
        )
    wasm = TesseractOCR(
        node_packages=fixture,
        lang_path=str(models),
        cache_path=str(tmp_path / "python-cache"),
    )
    try:
        assert await wasm.recognize(png) == reference[0]
        assert await wasm.recognize(png, {"language": "eng"}) == reference[1]
        assert (
            await asyncio.gather(*(wasm.recognize(png) for _ in range(4)))
            == [reference[0]] * 4
        )
        with pytest.raises(ValueError, match="traineddata code"):
            await wasm.recognize(png, {"language": "../eng"})
        await wasm.dispose()
        assert await wasm.recognize(png) == reference[2]
    finally:
        await wasm.dispose()


@pytest.mark.parametrize("compressed", [True, False])
async def test_tesseract_downloads_and_reuses_installed_models(
    png, english_traineddata, compressed, tmp_path, monkeypatch
):
    executable, traineddata = english_traineddata
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    requested = []
    payload = gzip.compress(traineddata) if compressed else traineddata

    class ModelSource(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            requested.append(self.path)
            if len(requested) == 1:
                self.send_error(503)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), ModelSource) as server:
        worker = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        provider = TesseractOCR(
            executable=executable,
            lang_path=f"http://127.0.0.1:{server.server_port}/models",
            cache_path=str(tmp_path),
            gzip=compressed,
        )
        try:
            with pytest.raises(RuntimeError, match="could not load its traineddata"):
                await provider.recognize(png)
            assert not list(tmp_path.iterdir())
            results = await asyncio.gather(
                provider.recognize(png), provider.recognize(png)
            )
            assert all(
                result["text"].strip() == "MOLECULE OCR 42" for result in results
            )
        finally:
            await provider.close()
            server.shutdown()
            worker.join()
    expected = "/models/eng.traineddata.gz" if compressed else "/models/eng.traineddata"
    assert requested == [expected, expected]
    assert (tmp_path / "eng.traineddata").read_bytes() == traineddata

    offline = TesseractOCR(executable=executable, lang_path=tmp_path.as_uri())
    try:
        assert await offline.recognize(png) == results[0]
    finally:
        await offline.close()


@pytest.fixture
def ocr_receiver():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, dict(self.headers.items()), body))
            if (
                self.path.endswith("/ocr/recognize")
                and body.get("language") == "reject"
            ):
                self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.send_header("Retry-After", "2")
                self.end_headers()
                self.wfile.write(
                    b'{"error":"private OCR response","errorKey":"broker.error.rateLimited"}'
                )
                return
            self.send_response(200)
            if self.path == "/v1/chat/completions":
                text = (
                    "\nOCR fixture\n"
                    if body["model"] == DEFAULT_TELEOCR_MODEL
                    else "```text\nOCR fixture\n```"
                )
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for payload in (
                    {
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"content": text},
                                "finish_reason": None,
                            }
                        ]
                    },
                    {
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 8, "completion_tokens": 3},
                    },
                ):
                    self.wfile.write(("data: " + json.dumps(payload) + "\n\n").encode())
                self.wfile.write(b"data: [DONE]\n\n")
                return
            if self.path == "/":
                result = {
                    "Blocks": [
                        {"BlockType": "LINE", "Text": "First", "Confidence": 80},
                        {"BlockType": "WORD", "Text": "Ignored", "Confidence": 20},
                        {"BlockType": "LINE", "Text": "Second", "Confidence": 100},
                    ]
                }
            else:
                result = {
                    "text": "Hosted fixture",
                    "pages": [{"pageNumber": 1, "text": "Hosted fixture"}],
                }
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(result).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests
        finally:
            server.shutdown()
            thread.join()


async def test_vision_chat_and_teleocr_budget_through_a_model_server(
    ocr_receiver, png, monkeypatch
):
    base, requests = ocr_receiver
    monkeypatch.delenv("TELEOCR_MODEL", raising=False)
    ai = LocalAI(api_key="", base_url=base + "/v1", model="fixture-vision")
    llm = LlmOCR(ai=ai, instructions="Preserve tabs", max_output_tokens=1024)
    tele = TeleOCR(ai=ai, max_output_tokens=12)
    assert (await llm.recognize(png, {"language": "de"}))["text"] == "OCR fixture"
    assert (await tele.recognize(png, {"language": "ignore-me"}))[
        "text"
    ] == "OCR fixture"
    with pytest.raises(TeleOcrTruncatedError) as truncated:
        await TeleOCR(ai=ai, max_output_tokens=3).recognize(png)
    assert truncated.value.partial_text == "OCR fixture"
    assert truncated.value.max_output_tokens == 3
    local, specialized, _ = [body for _, _, body in requests]
    assert local["messages"][1]["content"][0]["image_url"]["url"].startswith(
        "data:image/png;base64,"
    )
    assert "Preserve tabs" in local["messages"][0]["content"]
    assert 'be in "de"' in local["messages"][1]["content"][1]["text"]
    assert "temperature" not in local
    assert (
        specialized["model"] == DEFAULT_TELEOCR_MODEL
        and specialized["temperature"] == 0
    )
    assert (
        specialized["messages"][1]["content"][1]["text"]
        == "Please output the text content from the image."
    )


async def test_teleocr_matches_original_prompts_and_budget(
    png, monkeypatch, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_OCR_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original AI core fixture is required")
    monkeypatch.setenv("TELEOCR_MODEL", "fixture-model")
    marker = uuid4().hex
    parts = ["\ufeff  第一行\n", "Second line  \u00a0"]
    received = []

    class FixtureAI:
        name = "fixture"

        async def chat(self, params):
            received.append(params)
            if params["model"] == "fail":
                yield {"type": "error", "message": marker, "errorKey": "imageTooLarge"}
                return
            for part in parts:
                yield {"type": "text", "content": part}
            yield {"type": "usage", "usage": {"inputTokens": 18, "outputTokens": 8}}
            yield {"type": "done", "usage": {"inputTokens": 18, "outputTokens": 6}}

    bonds = BondRegistry()
    AI(bonds).set_provider(FixtureAI())
    default = await TeleOCR(bonds).recognize(png, {"language": "ignored"})
    custom = await TeleOCR(ai=FixtureAI(), model="", max_output_tokens=9).recognize(png)
    with pytest.raises(TeleOcrTruncatedError) as truncated:
        await TeleOCR(bonds, max_output_tokens=8).recognize(png)
    with pytest.raises(OcrModelError) as refused:
        await TeleOCR(bonds, model="fail").recognize(png)
    assert marker not in str(refused.value)

    reference = await run_original_provider(
        "bonds/ocr/teleocr",
        """
        const {setProvider} = await import('@molecule/api-ai');
        const received = [];
        const ai = {name: 'fixture', async *chat(params) {
          received.push(params);
          if (params.model === 'fail') {
            yield {type: 'error', message: data.marker, errorKey: 'imageTooLarge'};
            return;
          }
          for (const content of data.parts) yield {type: 'text', content};
          yield {type: 'usage', usage: {inputTokens:18, outputTokens:8}};
          yield {type: 'done', usage: {inputTokens:18, outputTokens:6}};
        }};
        process.env.TELEOCR_MODEL = 'fixture-model';
        setProvider(ai);
        const image = {data: Buffer.from(data.image,'base64'), mimeType: 'image/png'};
        const results = [
          await provider.createProvider().recognize(image, {language:'ignored'}),
          await provider.createProvider({ai, model:'', maxOutputTokens:9}).recognize(image),
        ];
        try { await provider.createProvider({maxOutputTokens:8}).recognize(image); }
        catch (error) { results.push([error.name, error.message, error.partialText, error.maxOutputTokens]); }
        try { await provider.createProvider({model:'fail'}).recognize(image); }
        catch (error) { results.push(error.errorKey); }
        process.stdout.write(JSON.stringify({results, received}));
        """,
        {"image": b64encode(png["data"]).decode(), "parts": parts, "marker": marker},
        fixtures=(fixture,),
    )
    error = truncated.value
    assert reference == {
        "results": [
            default,
            custom,
            [
                "TeleOcrTruncatedError",
                str(error),
                error.partial_text,
                error.max_output_tokens,
            ],
            refused.value.error_key,
        ],
        "received": received,
    }


async def test_llm_ocr_matches_original_prompts_limits_streaming_and_errors(
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_OCR_JS_DIR")
    if not fixture:
        pytest.skip("The original TypeScript LLM OCR fixture is required")
    private = uuid4().hex
    received = []
    parts = ["\ufeff```text\n", "First line\n", "Second Line", "\n```\u00a0"]

    class VisionModel:
        name = "fixture"

        async def chat(self, params):
            received.append(params)
            if params.get("model") == "fail":
                yield {"type": "error", "message": private, "errorKey": "imageTooLarge"}
                return
            for part in parts:
                yield {"type": "text", "content": part}
            yield {"type": "done"}

    case_bytes = (0, 9, 2049, 70_001, 17)
    raw = [
        {"data": bytes([42]) * size, "mimeType": "image/webp"} for size in case_bytes
    ]
    config = {"instructions": "Preserve tabs", "language": "de"}
    explicit = {
        **config,
        "model": "custom",
        "temperature": 0,
        "max_output_tokens": 1200,
    }
    bonds = BondRegistry()
    AI(bonds).set_provider(VisionModel())
    default = LlmOCR(bonds, **config)
    results = [await default.recognize(image) for image in raw[:-1]]
    results.append(
        await LlmOCR(ai=VisionModel(), **explicit).recognize(
            raw[-1], {"language": "fr"}
        )
    )
    with pytest.raises(OcrModelError) as failure:
        await LlmOCR(bonds, model="fail").recognize(raw[0])
    expected_error = {"message": str(failure.value), "key": failure.value.error_key}

    original = await run_original_provider(
        "bonds/ocr/llm",
        """
const {setProvider} = await import('@molecule/api-ai');
const {createProvider} = provider;
const received = [];
const ai = { name: 'fixture', async *chat(params) {
  received.push(params);
  if (params.model === 'fail') {
    yield {type: 'error', message: data.private, errorKey: 'imageTooLarge'};
    return;
  }
  for (const content of data.parts) yield {type: 'text', content};
  yield {type: 'done'};
} };
setProvider(ai);
const input = size => ({data: Buffer.alloc(size, 42), mimeType: 'image/webp'});
const options = { instructions: 'Preserve tabs', language: 'de' };
const fallback = createProvider(options);
const results = [];
for (const size of data.sizes.slice(0, -1)) results.push(await fallback.recognize(input(size)));
const explicit = createProvider({...options, ai, model: 'custom', temperature: 0, maxOutputTokens: 1200});
results.push(await explicit.recognize(input(data.sizes.at(-1)), {language:'fr'}));
let error;
try { await createProvider({model: 'fail'}).recognize(input(0)); }
catch (reason) { error = {message: reason.message, key: reason.errorKey}; }
const serialized = JSON.stringify({results, received, error});
if (serialized.includes(data.private)) throw new Error('Model diagnostics exposed');
process.stdout.write(serialized);
        """,
        {"private": private, "parts": parts, "sizes": case_bytes},
        fixtures=(fixture,),
    )
    assert private not in str(failure.value)
    assert original == {
        "results": results,
        "received": received,
        "error": expected_error,
    }
    assert [event["maxTokens"] for event in received] == [
        1024,
        1024,
        1025,
        32000,
        1200,
        1024,
    ]


async def test_textract_and_hosted_ocr_requests_and_limits(ocr_receiver, png):
    pytest.importorskip("boto3")
    base, requests = ocr_receiver
    credentials = {"accessKeyId": "fixture-access", "secretAccessKey": "fixture-secret"}
    aws = TextractOCR(region="us-east-1", endpoint=base, credentials=credentials)
    hosted = MoleculeOCR("fixture-key", services_url=base + "/api/v1/services")
    try:
        output = await aws.recognize(png, {"language": "ignored"})
        assert output == {
            "text": "First\nSecond",
            "pages": [{"pageNumber": 1, "text": "First\nSecond", "confidence": 0.9}],
        }
        assert (await hosted.recognize(png, {"language": "en"}))[
            "text"
        ] == "Hosted fixture"
        encoded = b64encode(png["data"]).decode()
        path, headers, request = requests[0]
        assert path == "/" and headers["X-Amz-Target"] == "Textract.DetectDocumentText"
        assert headers["Authorization"].startswith(
            "AWS4-HMAC-SHA256 Credential=fixture-access/"
        )
        assert request == {"Document": {"Bytes": encoded}}
        path, headers, request = requests[1]
        assert path == "/api/v1/services/ocr/recognize"
        assert headers["Authorization"] == "Bearer fixture-key"
        assert request == {"image": encoded, "mimeType": "image/png", "language": "en"}
        with pytest.raises(ValueError, match="PNG or JPEG"):
            await aws.recognize({"mimeType": "image/gif", "data": b"fixture"})
        with pytest.raises(MoleculeServiceError) as oversized:
            await hosted.recognize(
                {"mimeType": "image/png", "data": b"x" * (8 * 1024 * 1024 + 1)}
            )
        assert oversized.value.status == 413 and len(requests) == 2
    finally:
        await aws.close()


async def test_hosted_ocr_when_configured(png):
    if not os.getenv("MOLECULE_API_KEY"):
        pytest.skip("MOLECULE_API_KEY is not configured")
    result = await MoleculeOCR().recognize(png)
    assert "MOLECULE" in result["text"]


async def test_textract_matches_original_aws_sdk_wire(
    ocr_receiver, png, run_original_provider
):
    pytest.importorskip("boto3")
    fixture = os.getenv("MOLECULE_TEST_OCR_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original AWS Textract SDK fixture is required")
    endpoint, requests = ocr_receiver
    credentials = {
        "accessKeyId": uuid4().hex,
        "secretAccessKey": uuid4().hex,
        "sessionToken": uuid4().hex,
    }
    reference = await run_original_provider(
        "bonds/ocr/textract",
        """
        const engine = provider.createProvider(data.config);
        const content = Buffer.from(data.image, 'base64');
        const results = [];
        for (const mimeType of ['image/png', 'image/jpg', 'image/tiff']) {
          try { results.push(await engine.recognize({mimeType, data: content}, {language: 'ignored'})); }
          catch (error) { results.push(error.message.includes('PNG or JPEG')); }
        }
        process.stdout.write(JSON.stringify(results));
        """,
        {
            "config": {
                "endpoint": endpoint,
                "credentials": credentials,
                "region": "us-west-2",
            },
            "image": b64encode(png["data"]).decode(),
        },
        fixtures=(fixture,),
    )
    engine = TextractOCR(endpoint=endpoint, credentials=credentials, region="us-west-2")
    try:
        actual = [
            await engine.recognize(png, {"language": "ignored"}),
            await engine.recognize({**png, "mimeType": "image/jpg"}),
        ]
        with pytest.raises(ValueError, match="PNG or JPEG"):
            await engine.recognize({**png, "mimeType": "image/tiff"})
        with pytest.raises(ValueError, match="5 MB"):
            await engine.recognize({**png, "data": b"x" * (5 * 1024 * 1024 + 1)})
    finally:
        await engine.close()
    assert reference == [*actual, True]
    encoded = {"Document": {"Bytes": b64encode(png["data"]).decode()}}
    assert [(path, body) for path, _, body in requests] == [("/", encoded)] * 4
    for _, headers, _ in requests:
        canonical = {name.lower(): value for name, value in headers.items()}
        assert canonical.get("x-amz-target") == "Textract.DetectDocumentText"
        assert canonical.get("x-amz-security-token") == credentials["sessionToken"]
        auth = canonical.get("authorization", "")
        signed = auth.startswith(
            f"AWS4-HMAC-SHA256 Credential={credentials['accessKeyId']}/"
        )
        assert signed and "/us-west-2/textract/aws4_request" in auth


async def test_hosted_ocr_matches_typescript_on_the_same_receiver(ocr_receiver, png):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/ocr/molecule/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("The original hosted OCR provider is required")
    base, requests = ocr_receiver
    key = uuid4().hex
    endpoint = f"{base}/api/v1/services/"
    provider = MoleculeOCR(key, services_url=endpoint)
    result = await provider.recognize(png, {"language": "es-ES"})
    with pytest.raises(MoleculeServiceError) as failure:
        await provider.recognize(png, {"language": "reject"})
    error = failure.value
    expected_error = [
        str(error),
        error.status,
        error.error_key,
        error.retry_after_seconds,
    ]
    expected_requests = [(path, body) for path, _, body in requests]
    requests.clear()
    script = """
        import { readFileSync } from 'node:fs';
        const { createProvider } = await import(process.argv[1]);
        const { endpoint, image } = JSON.parse(readFileSync(0, 'utf8'));
        const provider = createProvider({ servicesUrl: endpoint });
        const input = { data: Buffer.from(image, 'base64'), mimeType: 'image/png' };
        const result = await provider.recognize(input, { language: 'es-ES' });
        let error;
        try { await provider.recognize(input, { language: 'reject' }); }
        catch (caught) {
          error = [caught.message, caught.status, caught.errorKey, caught.retryAfterSeconds];
        }
        process.stdout.write(JSON.stringify({ result, error }));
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
    payload = json.dumps(
        {"endpoint": endpoint, "image": b64encode(png["data"]).decode()}
    )
    output, diagnostics = await asyncio.wait_for(
        process.communicate(payload.encode()), 15
    )
    assert process.returncode == 0, "The original hosted OCR fixture failed"
    assert not any(
        secret in output + diagnostics
        for secret in (key.encode(), b"private OCR response")
    )
    assert json.loads(output) == {"result": result, "error": expected_error}
    assert [(path, body) for path, _, body in requests] == expected_requests
    assert all(
        next(
            value
            for field, value in headers.items()
            if field.lower() == "authorization"
        )
        == f"Bearer {key}"
        for _, headers, _ in requests
    )


async def test_aws_textract_when_configured(png):
    if not (os.getenv("AWS_ACCESS_KEY_ID") and os.getenv("AWS_SECRET_ACCESS_KEY")):
        pytest.skip("AWS Textract credentials are not configured")
    aws = TextractOCR()
    try:
        assert "MOLECULE" in (await aws.recognize(png))["text"]
    finally:
        await aws.close()
