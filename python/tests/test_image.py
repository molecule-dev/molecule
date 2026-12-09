"""The image provider contract, real codecs, and hosted transform protocol."""

import base64
import json
import os
import shutil
import subprocess
from asyncio import to_thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.molecule_image import MoleculeImageProvider
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.image import Image

PIL = pytest.importorskip("PIL.Image")


def png() -> bytes:
    image = PIL.new("RGBA", (7, 5))
    image.putdata(
        [(x * 33, y * 43, 96, 255 if y else 96) for y in range(5) for x in range(7)]
    )
    result = BytesIO()
    image.save(result, "PNG")
    return result.getvalue()


def pixels(data: bytes):
    with PIL.open(BytesIO(data)) as image:
        return image.size, image.convert("RGBA").tobytes()


async def test_image_dispatch_isolated_between_apps_and_optional_methods():
    image = Image(BondRegistry())
    elsewhere = Image(BondRegistry())
    with pytest.raises(LookupError, match="Image provider not configured"):
        await image.get_metadata(b"input")

    class Provider:
        async def resize(self, data, options):
            return data + str(options["width"]).encode()

        crop = resize
        optimize = resize
        thumbnail = resize
        convert = resize

        async def get_metadata(self, data):
            return {
                "width": 1,
                "height": 2,
                "size": len(data),
                "format": "png",
                "hasAlpha": True,
            }

    image.set_provider(Provider())
    assert image.has_provider() and not elsewhere.has_provider()
    assert await image.resize(b"fixture", {"width": 7}) == b"fixture7"
    assert (await image.get_metadata(b"fixture"))["size"] == 7
    for operation, args in (
        (image.rotate, ({"angle": 90},)),
        (image.flip, ()),
        (image.flop, ()),
    ):
        with pytest.raises(NotImplementedError):
            await operation(b"fixture", *args)


async def test_libvips_formats_resize_and_metadata_policy():
    pytest.importorskip("pyvips")
    from molecule_api.bonds.sharp_image import SharpConfig, SharpImageProvider

    sharp = SharpImageProvider()
    data = png()
    for format in ("jpeg", "png", "webp", "avif", "gif", "tiff"):
        converted = await sharp.convert(data, format, 65)
        metadata = await sharp.get_metadata(converted)
        assert (metadata["width"], metadata["height"]) == (7, 5)
        assert metadata["format"] == ("heif" if format == "avif" else format)
        assert metadata["size"] == len(converted)
        assert metadata["hasAlpha"] == (format not in ("jpeg", "tiff"))
    for fit, size in [
        ("cover", (4, 4)),
        ("fill", (4, 4)),
        ("contain", (4, 4)),
        ("inside", (4, 3)),
        ("outside", (6, 4)),
    ]:
        output = await sharp.resize(data, {"width": 4, "height": 4, "fit": fit})
        assert pixels(output)[0] == size
    cover = await sharp.resize(
        data, {"width": 10, "height": 8, "withoutEnlargement": True}
    )
    assert pixels(cover)[0] == (7, 5)
    contained = await sharp.resize(
        data,
        {
            "width": 10,
            "height": 11,
            "fit": "contain",
            "withoutEnlargement": True,
            "background": "transparent",
        },
    )
    assert pixels(contained)[0] == (10, 11) and pixels(contained)[1][:4] == bytes(4)
    assert pixels(await sharp.thumbnail(data, 3))[0] == (3, 3)
    with pytest.raises(ValueError, match="pixel limit"):
        await SharpImageProvider(SharpConfig(limit_input_pixels=10)).convert(
            data, "jpeg"
        )

    with BytesIO() as target:
        exif = PIL.Exif()
        exif[274], exif[315] = 6, "Fixture artist"
        PIL.new("RGB", (9, 4), "teal").save(target, "JPEG", dpi=(144, 144), exif=exif)
        jpeg = target.getvalue()
    assert (await sharp.get_metadata(jpeg))["orientation"] == 6
    assert (await sharp.get_metadata(jpeg))["density"] == 144
    for options in ({}, {"stripMetadata": False}):
        output = await sharp.optimize(jpeg, options)
        with PIL.open(BytesIO(output)) as document:
            assert document.size == (4, 9)
            assert document.getexif().get(315) == (
                "Fixture artist" if options else None
            )
            assert document.getexif().get(274) in (None, 1)


async def test_jimp_codec_discovery_and_resize_rotate_behavior():
    from molecule_api.bonds.jimp_image import JimpImageProvider, get_supported_formats

    jimp = JimpImageProvider()
    data = png()
    assert get_supported_formats() == ("jpeg", "png", "gif", "tiff")
    for format in get_supported_formats():
        assert (await jimp.get_metadata(await jimp.convert(data, format)))[
            "format"
        ] == format
    assert pixels(await jimp.resize(data, {"height": 10}))[0] == (14, 10)
    assert pixels(
        await jimp.resize(
            data, {"width": 4, "height": 9, "fit": "inside", "withoutEnlargement": True}
        )
    )[0] == (4, 9)
    assert pixels(await jimp.rotate(data, {"angle": 32}))[0] == (10, 10)
    assert pixels(await jimp.thumbnail(data, 4))[0] == (4, 4)
    with pytest.raises(ValueError, match='"webp" output.+@molecule/api-image-sharp'):
        await jimp.optimize(b"invalid input", {"format": "webp"})
    with pytest.raises(ValueError, match='"avif" input.+@molecule/api-image-sharp'):
        await jimp.resize(bytes(4) + b"ftypavif", {})


async def test_primitives_match_decoded_pixels_from_published_providers():
    directory = os.getenv("MOLECULE_TEST_IMAGE_JS_DIR")
    if not directory or not shutil.which("node"):
        pytest.skip("Published image provider comparison is opt-in")
    pytest.importorskip("pyvips")
    from molecule_api.bonds.jimp_image import JimpImageProvider
    from molecule_api.bonds.sharp_image import SharpImageProvider

    script = """
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import fs from 'node:fs';
const data = Buffer.from(fs.readFileSync(0, 'utf8'), 'base64');
const result = {};
for (const name of ['sharp', 'jimp']) {
  const entry = join(process.argv[1], 'node_modules', '@molecule', `api-image-${name}`, 'dist', 'provider.js');
  const {createProvider} = await import(pathToFileURL(entry));
  const provider = createProvider();
  const operations = [provider.crop(data, {left: 1, top: 1, width: 3, height: 3}),
    provider.rotate(data, {angle: 90}), provider.flip(data), provider.flop(data)];
  result[name] = (await Promise.all(operations)).map(buffer => buffer.toString('base64'));
}
process.stdout.write(JSON.stringify(result));
"""
    data = png()
    result = await to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", script, directory],
        input=base64.b64encode(data),
        capture_output=True,
        check=True,
        timeout=20,
    )
    expected = json.loads(result.stdout)
    for name, provider in (
        ("sharp", SharpImageProvider()),
        ("jimp", JimpImageProvider()),
    ):
        actual = [
            await provider.crop(data, {"left": 1, "top": 1, "width": 3, "height": 3}),
            await provider.rotate(data, {"angle": 90}),
            await provider.flip(data),
            await provider.flop(data),
        ]
        assert [pixels(output) for output in actual] == [
            pixels(base64.b64decode(output)) for output in expected[name]
        ]


@pytest.mark.parametrize("name", ["sharp", "jimp"])
async def test_exact_resize_pixels_and_metadata_from_original_provider(name):
    fixture = os.getenv("MOLECULE_TEST_IMAGE_JS_DIR")
    if not fixture or not shutil.which("node"):
        pytest.skip("The pinned image contract fixture is required")
    pytest.importorskip("pyvips")
    from molecule_api.bonds.jimp_image import JimpImageProvider
    from molecule_api.bonds.sharp_image import SharpImageProvider

    data = png()
    source = PIL.new("RGB", (31, 23))
    source.putdata(
        [(x * 7, y * 11, (x * y) % 255) for y in range(23) for x in range(31)]
    )
    photo = BytesIO()
    source.save(photo, "JPEG", quality=95)
    options = [
        {"width": 3, "height": 4, "fit": "cover"},
        {"width": 5, "height": 7, "fit": "contain", "background": "transparent"},
        {
            "width": 3,
            "height": 4,
            "fit": "contain",
            "background": "rgba(40, 120, 62, 0.5)",
        },
        {"width": 3, "height": 2, "fit": "fill"},
        {"width": 3, "height": 2, "fit": "inside"},
        {"width": 3, "height": 2, "fit": "outside"},
        {"width": 13},
        {"width": 7, "fit": "fill"},
        {"width": 9, "height": 11, "withoutEnlargement": True},
    ]
    script = """
        import {pathToFileURL} from 'node:url';
        import {join} from 'node:path';
        import {readFileSync} from 'node:fs';
        const {input,options,photo}=JSON.parse(readFileSync(0,'utf8'));
        const data=Buffer.from(input,'base64');
        const entry=join(process.argv[1],'node_modules','@molecule',`api-image-${process.argv[2]}`,'dist','provider.js');
        const {createProvider}=await import(pathToFileURL(entry));
        const api=createProvider();
        const results=await Promise.all(options.map(value=>api.resize(data,value)));
        console.log(JSON.stringify({
          image:await api.getMetadata(data),
          thumbnail:(await api.thumbnail(data,4)).toString('base64'),
          rotated:(await api.rotate(data,{angle:32,background:'transparent'})).toString('base64'),
          reduced:(await api.resize(Buffer.from(photo,'base64'),{width:4,height:3})).toString('base64'),
          pixels:results.map(result=>result.toString('base64')),
        }));
    """
    original = await to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", script, fixture, name],
        input=json.dumps(
            {
                "input": base64.b64encode(data).decode(),
                "options": options,
                "photo": base64.b64encode(photo.getvalue()).decode(),
            }
        ),
        capture_output=True,
        check=True,
        timeout=20,
        text=True,
    )
    expected = json.loads(original.stdout)
    provider = SharpImageProvider() if name == "sharp" else JimpImageProvider()
    assert await provider.get_metadata(data) == expected["image"]
    assert pixels(await provider.thumbnail(data, 4)) == pixels(
        base64.b64decode(expected["thumbnail"])
    )
    assert pixels(
        await provider.rotate(data, {"angle": 32, "background": "transparent"})
    ) == pixels(base64.b64decode(expected["rotated"]))
    for request, encoded in zip(options, expected["pixels"], strict=True):
        assert pixels(await provider.resize(data, request)) == pixels(
            base64.b64decode(encoded)
        ), request
    actual_photo = pixels(
        await provider.resize(photo.getvalue(), {"width": 4, "height": 3})
    )
    expected_photo = pixels(base64.b64decode(expected["reduced"]))
    assert actual_photo[0] == expected_photo[0]
    if name == "sharp":
        assert actual_photo[1] == expected_photo[1]


async def test_hosted_transform_wire_contract_and_private_diagnostics(
    run_original_provider,
):
    received = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append(
                (
                    self.path,
                    self.headers.get("Authorization") == "Bearer image-fixture",
                    request,
                )
            )
            if request["ops"][0]["op"] == "resize":
                status, response = (
                    429,
                    {
                        "errorKey": "broker.error.rateLimited",
                        "error": "private upstream diagnostics",
                    },
                )
            else:
                status, response = (
                    200,
                    {
                        "data": "dHJhbnNmb3JtZWQ=",
                        "mimeType": "image/png",
                        "width": 3,
                        "height": 2,
                        "format": "png",
                        "bytes": 11,
                    },
                )
            body = json.dumps(response).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Retry-After", "2")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            services_url = f"http://127.0.0.1:{server.server_port}/services/"
            provider = MoleculeImageProvider(
                api_key="image-fixture",
                services_url=services_url,
            )
            assert await provider.convert(b"source", "png", 70) == b"transformed"
            assert await provider.flip(b"source") == b"transformed"
            ops = [
                {"op": "crop", "left": 0, "top": 0, "width": 3, "height": 2},
                {"op": "flop"},
            ]
            result = await provider.transform(b"source", ops)
            assert (result["width"], result["height"], result["mimeType"]) == (
                3,
                2,
                "image/png",
            )
            assert received == [
                (
                    "/services/image/transform",
                    True,
                    {"image": "c291cmNl", "ops": operations},
                )
                for operations in (
                    [{"op": "convert", "format": "png", "quality": 70}],
                    [{"op": "flip"}],
                    ops,
                )
            ]
            with pytest.raises(MoleculeServiceError) as error:
                await provider.resize(b"source", {"width": 1})
            assert (
                error.value.status == 429
                and error.value.error_key == "broker.error.rateLimited"
            )
            assert error.value.retry_after_seconds == 2 and "private" not in str(
                error.value
            )
            for awaitable, status in [
                (provider.transform(b"", ops), 400),
                (provider.transform(b"source", []), 400),
                (provider.transform(b"source", ops * 4), 413),
                (provider.get_metadata(b"source"), 400),
            ]:
                with pytest.raises(MoleculeServiceError) as refusal:
                    await awaitable
                assert refusal.value.status == status
            assert len(received) == 4
            if fixtures := os.getenv("MOLECULE_TEST_BROWSER_JS_DIR"):
                await _compare_original_hosted_image(
                    provider,
                    received,
                    run_original_provider,
                    services_url,
                    ops,
                    fixtures,
                )
        finally:
            server.shutdown()
            worker.join()
    with pytest.raises(ValueError, match="requires HTTPS"):
        MoleculeImageProvider(services_url="http://example.org/image")


async def _compare_original_hosted_image(
    provider,
    received,
    run_original_provider,
    services_url,
    ops,
    fixtures,
):
    received.clear()
    reference = await run_original_provider(
        "bonds/image/molecule",
        """
                const subject = new provider.MoleculeImageProvider({
                  apiKey: 'image-fixture', servicesUrl: data.services,
                });
                const image = Buffer.from('source');
                const ops = [
                  ['crop', {left: 0, top: 0, width: 3, height: 2}],
                  ['rotate', {angle: 37, background: 'transparent'}],
                  ['convert', 'png'],
                  ['convert', 'png', 70],
                  ['thumbnail', 4],
                  ['optimize'],
                  ['optimize', {quality: 70, stripMetadata: true}],
                  ['flip'],
                  ['flop'],
                  ['resize', {width: 1}],
                  ['getMetadata'],
                  ['transform', data.ops],
                ];
                const results = [];
                for (const [method, ...args] of ops) {
                  try {
                    const output = await subject[method](image, ...args);
                    results.push(Buffer.isBuffer(output) ? output.toString('base64') : output);
                  } catch (error) {
                    results.push({status: error.status, errorKey: error.errorKey});
                  }
                }
                process.stdout.write(JSON.stringify(results));
                """,
        {"services": services_url, "ops": ops},
        fixtures=(fixtures,),
    )
    original_requests = received.copy()
    received.clear()
    actual = []
    for method, args in [
        (provider.crop, ({"left": 0, "top": 0, "width": 3, "height": 2},)),
        (provider.rotate, ({"angle": 37, "background": "transparent"},)),
        (provider.convert, ("png",)),
        (provider.convert, ("png", 70)),
        (provider.thumbnail, (4,)),
        (provider.optimize, ()),
        (provider.optimize, ({"quality": 70, "stripMetadata": True},)),
        (provider.flip, ()),
        (provider.flop, ()),
        (provider.resize, ({"width": 1},)),
        (provider.get_metadata, ()),
        (provider.transform, (ops,)),
    ]:
        try:
            output = await method(b"source", *args)
        except MoleculeServiceError as error:
            actual.append({"status": error.status, "errorKey": error.error_key})
        else:
            actual.append(
                base64.b64encode(output).decode()
                if isinstance(output, bytes)
                else output
            )
    assert actual == reference
    assert received == original_requests
