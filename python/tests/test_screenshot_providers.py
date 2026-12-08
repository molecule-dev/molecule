"""Exercise screenshot rendering and the hosted capture wire contract."""

import base64
import json
import os
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.molecule_screenshots import MoleculeScreenshots
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.screenshots import Screenshots


@pytest.mark.parametrize(
    ("environment_value", "expected"), [("90000", 90_000), ("invalid", 30_000)]
)
async def test_chromium_launch_uses_its_own_bounded_timeout(
    monkeypatch, environment_value, expected
):
    pytest.importorskip("playwright")
    from molecule_api.bonds import chromium

    monkeypatch.setenv("CHROMIUM_LAUNCH_TIMEOUT_MS", environment_value)
    browser = object()
    launch = AsyncMock(return_value=browser)
    runner = SimpleNamespace(chromium=SimpleNamespace(launch=launch))
    manager = SimpleNamespace(start=AsyncMock(return_value=runner))
    monkeypatch.setattr(chromium, "async_playwright", lambda: manager)
    config = chromium.ChromiumConfig(executable_path="/fixture/pinned-chromium")
    assert await chromium.Chromium(config)._open() == (runner, browser)
    assert launch.await_args.kwargs["timeout"] == expected
    assert launch.await_args.kwargs["executable_path"] == "/fixture/pinned-chromium"
    assert config.timeout_ms == 30_000


@pytest.fixture
def screenshot_origin():
    requests = []
    image = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLogAAAAASUVORK5CYII="
    )

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, mime, body, **headers):
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            requests.append((self.path,))
            if self.path == "/redirect":
                self.reply(302, "text/plain", b"", Location="/page")
            elif self.path == "/style":
                self.reply(200, "text/css", b"body { background: rgb(16, 32, 48); }")
            else:
                self.reply(200, "text/html", b'<link rel="stylesheet" href="/style">')

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(
                (
                    self.path,
                    self.headers.get("Authorization") == "Bearer screenshot-fixture",
                    request,
                )
            )
            if request.get("html") == "refused":
                self.reply(
                    429,
                    "application/json",
                    b'{"error":"private upstream text","errorKey":"broker.error.rateLimited"}',
                    **{"Retry-After": "5"},
                )
                return
            self.reply(
                200,
                "application/json",
                json.dumps(
                    {
                        "data": base64.b64encode(image).decode(),
                        "mimeType": "image/png",
                        "bytes": len(image),
                        "width": 1,
                        "height": 1,
                    }
                ).encode(),
            )

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", requests, image
        finally:
            server.shutdown()
            worker.join()


async def test_hosted_screenshot_contract_and_app_scope(screenshot_origin):
    origin, requests, image = screenshot_origin
    provider = MoleculeScreenshots(
        api_key="screenshot-fixture", services_url=f"{origin}/services/"
    )
    scope = Screenshots(BondRegistry())
    assert not scope.has_provider()
    with pytest.raises(LookupError, match="Screenshot provider not configured"):
        await scope.capture({"html": "<p>Fixture</p>"})
    scope.set_provider(provider)
    assert scope.get_provider() is provider
    options = {"width": 120, "height": 90, "scale": 2, "delayMs": 0}
    assert await scope.capture({"html": "<p>Fixture</p>"}, options) == image
    result = await provider.capture_with_meta({"url": "https://example.test/"})
    assert (result["mimeType"], result["width"], result["height"], result["bytes"]) == (
        "image/png",
        1,
        1,
        len(image),
    )
    assert requests == [
        (
            "/services/screenshots/capture",
            True,
            {"html": "<p>Fixture</p>", "options": options},
        ),
        ("/services/screenshots/capture", True, {"url": "https://example.test/"}),
    ]
    with pytest.raises(MoleculeServiceError, match="exactly one") as invalid:
        await scope.capture({"url": "https://example.test/", "html": "text"})
    assert invalid.value.status == 400
    with pytest.raises(MoleculeServiceError, match="pixel budget"):
        await scope.capture({"html": "text"}, {"fullPage": True})
    with pytest.raises(MoleculeServiceError) as oversized:
        await scope.capture({"html": "🌐" * 1_000_001})
    assert oversized.value.status == 413
    with pytest.raises(
        MoleculeServiceError, match="Too many screenshot requests"
    ) as refused:
        await scope.capture({"html": "refused"})
    assert refused.value.error_key == "broker.error.rateLimited"
    assert refused.value.retry_after_seconds == 5
    assert "private upstream text" not in str(refused.value)


async def test_chromium_screenshot_dimensions_formats_and_egress(screenshot_origin):
    pytest.importorskip("playwright")
    image = pytest.importorskip("PIL.Image")
    from molecule_api.bonds.public_network import PublicAddressError
    from molecule_api.bonds.puppeteer_screenshots import (
        PuppeteerScreenshots,
        PuppeteerScreenshotsConfig,
        image_dimensions,
    )

    binary = (
        os.getenv("MOLECULE_TEST_CHROMIUM_PATH")
        or shutil.which("chromium")
        or shutil.which("google-chrome")
    )
    if not binary and os.getenv("MOLECULE_TEST_CHROMIUM") != "1":
        pytest.skip("Chromium executable is unavailable")
    origin, requests, _ = screenshot_origin
    provider = PuppeteerScreenshots(PuppeteerScreenshotsConfig(executable_path=binary))
    private = PuppeteerScreenshots(
        PuppeteerScreenshotsConfig(
            executable_path=binary, allow_private_networks=True, reuse_browser=False
        )
    )
    try:
        with pytest.raises(PublicAddressError, match="requires a public address"):
            await provider.capture({"url": f"{origin}/page"})
        png = await provider.capture(
            {
                "html": f'''<link rel="stylesheet" href="{origin}/style"><body>
            <script>document.body.style.background = 'rgb(20,40,60)'</script>'''
            },
            {"width": 120, "height": 70, "scale": 2},
        )
        assert image_dimensions(png) == (240, 140)
        assert image.open(BytesIO(png)).getpixel((0, 0)) == (20, 40, 60)
        assert requests == []
        jpeg = await provider.capture(
            {"html": '<div style="height: 218px">Tall enough to scroll</div>'},
            {
                "width": 100,
                "height": 60,
                "format": "jpeg",
                "quality": 88,
                "fullPage": True,
            },
        )
        assert image_dimensions(jpeg) == (100, 234)
        assert image.open(BytesIO(jpeg)).format == "JPEG"
        with pytest.raises(ValueError, match="pixel budget"):
            await provider.capture(
                {"html": "Too large"}, {"width": 3840, "height": 3840, "scale": 3}
            )
        rendered = await private.capture(
            {"url": f"{origin}/redirect"}, {"width": 100, "height": 100}
        )
        assert image.open(BytesIO(rendered)).getpixel((0, 0)) == (16, 32, 48)
        assert requests == [("/redirect",), ("/page",), ("/style",)]
    finally:
        await provider.close()
        await private.close()


async def test_screenshots_match_original_chromium_output(run_original_provider):
    fixtures = os.getenv("MOLECULE_TEST_BROWSER_JS_DIR")
    binary = os.getenv("MOLECULE_TEST_CHROMIUM_PATH")
    if not fixtures or not binary:
        pytest.skip("The pinned Puppeteer and Chromium fixtures are required")
    pytest.importorskip("playwright")
    image = pytest.importorskip("PIL.Image")
    image_chops = pytest.importorskip("PIL.ImageChops")
    from molecule_api.bonds.puppeteer_screenshots import (
        PuppeteerScreenshots,
        PuppeteerScreenshotsConfig,
        image_dimensions,
    )

    source = {
        "html": """<!doctype html><style>
        body {margin: 0; background: #eecc88}
        div {width: 90px; height: 186px; background: linear-gradient(#880022, #003366)}
        </style><div></div>"""
    }
    captures = [
        {"width": 134, "height": 78},
        {"width": 134, "height": 78, "scale": 1.5, "delayMs": 180},
        {"width": 134, "height": 78, "scale": 2, "fullPage": True},
        {"width": 134, "height": 78, "fullPage": True, "format": "jpeg", "quality": 73},
    ]
    sources = [
        {
            "html": source["html"] + "<script>setTimeout(() => { "
            "document.body.style.background = '#abc123' }, 80)</script>"
        }
        if "delayMs" in options
        else source
        for options in captures
    ]
    reference = await run_original_provider(
        "bonds/screenshots/puppeteer",
        """
        const subject = provider.createProvider({
          executablePath: data.binary, reuseBrowser: false,
        });
        const samples = [];
        for (const [index, options] of data.captures.entries()) {
          const result = await subject.capture(data.sources[index], options);
          samples.push({data: result.toString('base64'), ...provider.imageDimensions(result)});
        }
        process.stdout.write(JSON.stringify(samples));
        """,
        {"binary": binary, "sources": sources, "captures": captures},
        fixtures=(fixtures,),
    )
    provider = PuppeteerScreenshots(PuppeteerScreenshotsConfig(executable_path=binary))
    try:
        for source, options, expected in zip(sources, captures, reference, strict=True):
            actual = await provider.capture(source, options)
            assert image_dimensions(actual) == (expected["width"], expected["height"])
            with (
                image.open(BytesIO(actual)) as rendered,
                image.open(BytesIO(base64.b64decode(expected["data"]))) as original,
            ):
                assert rendered.format == original.format
                rgb, reference_rgb = rendered.convert("RGB"), original.convert("RGB")
                if rendered.format == "JPEG":
                    # Raster and lossy encoder rounding can shift decoded channels slightly.
                    delta = image_chops.difference(rgb, reference_rgb)
                    peak = max(upper for _, upper in delta.getextrema())
                    mean = sum(
                        (value % 256) * count
                        for value, count in enumerate(delta.histogram())
                    ) / (3 * delta.width * delta.height)
                    assert peak <= 8 and mean <= 1, (options, peak, mean)
                else:
                    assert rgb.tobytes() == reference_rgb.tobytes(), options
    finally:
        await provider.close()


async def test_hosted_screenshots_match_original_loopback(
    screenshot_origin,
    run_original_provider,
    monkeypatch,
):
    fixtures = os.getenv("MOLECULE_TEST_BROWSER_JS_DIR")
    if not fixtures:
        pytest.skip("The original provider dependencies are required")
    origin, requests, _ = screenshot_origin
    monkeypatch.delenv("MOLECULE_API_KEY", raising=False)
    services = f"{origin}/services///"
    cases = [
        [{"html": "<p>Fixture</p>"}, {"width": 120, "height": 90, "scale": 2}],
        [{"url": "https://example.test/"}],
        [{"html": "fixture"}, {"fullPage": True}],
        [{"url": "ftp://example.test/"}],
        [{"html": "refused"}],
    ]
    reference = await run_original_provider(
        "bonds/screenshots/molecule",
        """
        const subject = new provider.MoleculeScreenshotProvider({
          servicesUrl: data.services, apiKey: 'screenshot-fixture',
        });
        const result = [];
        for (const args of data.cases) {
          try {
            result.push(await subject.captureWithMeta(...args));
          } catch (error) {
            result.push({status: error.status, errorKey: error.errorKey});
          }
        }
        process.stdout.write(JSON.stringify(result));
        """,
        {"services": services, "cases": cases},
        fixtures=(fixtures,),
    )
    original_requests = requests.copy()
    requests.clear()
    provider = MoleculeScreenshots(api_key="screenshot-fixture", services_url=services)
    actual = []
    for args in cases:
        try:
            actual.append(await provider.capture_with_meta(*args))
        except MoleculeServiceError as error:
            actual.append({"status": error.status, "errorKey": error.error_key})
    assert actual == reference
    assert requests == original_requests
