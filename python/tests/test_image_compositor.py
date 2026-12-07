"""Layered image compositor pixels, output encoding, and HTTP handling."""

import asyncio
import json
import os
import shutil
import subprocess
from io import BytesIO

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.image_compositor import (
    RawImage,
    blend_channel,
    composite_image,
    composite_rgba,
    get_raster_codec,
    lerp_rgba,
    parse_css_color,
)
from molecule_api.image_compositor_handler import create_image_composite_handler


def test_color_and_alpha_interpolation_contract():
    assert parse_css_color("#0f3a") == (0, 255, 51, 170)
    assert parse_css_color("rgba(25%, 0, 255 / 50%)") == (64, 0, 255, 128)
    assert parse_css_color(" white ") == (255, 255, 255, 255)
    assert parse_css_color("nonsense") is None
    assert lerp_rgba((0, 0, 0, 0), (255, 255, 255, 255), 0.5) == (128, 128, 128, 128)
    assert [
        blend_channel(mode, 150, 200)
        for mode in ("normal", "multiply", "screen", "overlay")
    ] == [150, 118, 232, 210]


class RawFixture:
    async def decode(self, buffer):
        return RawImage(buffer, 2, 2)

    async def resize_raw(self, raw, width, height):
        raise AssertionError("this fixture already uses the requested size")

    async def encode(self, raw, format, quality=None):
        assert format == "png" and quality is None
        return raw.data


def _document():
    return {
        "width": 5,
        "height": 4,
        "background": "#325496",
        "layers": [
            {
                "kind": "fill",
                "color": "rgba(250,20,110,0.5)",
                "position": {"x": -1, "y": 0, "width": 5, "height": 3},
                "blendMode": "screen",
            },
            {
                "kind": "image",
                "src": bytes(
                    [255, 0, 0, 255, 0, 255, 0, 127, 0, 0, 255, 255, 255, 255, 255, 255]
                ),
                "position": {"x": 0.5, "y": 1},
                "opacity": 0.7,
                "blendMode": "overlay",
                "mask": {"width": 1, "height": 2, "data": bytes([255, 64])},
            },
            {
                "kind": "gradient",
                "gradient": {
                    "type": "linear",
                    "x0": 0,
                    "y0": 0,
                    "x1": 1,
                    "y1": 0,
                    "stops": [
                        {"offset": 1, "color": "#eef"},
                        {"offset": 0, "color": "transparent"},
                    ],
                },
                "position": {"x": 2, "y": -1, "width": 4, "height": 4},
                "blendMode": "multiply",
            },
            {
                "kind": "gradient",
                "gradient": {
                    "type": "radial",
                    "cx": 0.5,
                    "cy": 0.5,
                    "r": 0.4,
                    "stops": [
                        {"offset": 0, "color": "white"},
                        {"offset": 1, "color": "#1238"},
                    ],
                },
                "position": {"x": 2, "y": 0, "width": 4, "height": 4},
                "opacity": 0.5,
            },
        ],
    }


async def test_raw_image_clipping_mask_and_bond_resolution():
    registry = BondRegistry()
    with pytest.raises(LookupError):
        get_raster_codec(registry)
    registry.bond("image", object())
    with pytest.raises(TypeError):
        get_raster_codec(registry)
    codec = RawFixture()
    registry.bond("image", codec)
    doc = _document()
    raster = await composite_rgba(doc, codec)
    assert (raster.width, raster.height) == (5, 4) and len(raster.data) == 80
    assert raster.data[:4] != bytes((50, 84, 150, 255))
    assert await composite_image(doc, bonds=registry) == raster.data
    with pytest.raises(ValueError, match="positive integers"):
        await composite_rgba({**doc, "width": 0}, codec)
    layer = doc["layers"][1]
    layer["mask"]["data"] = b""
    with pytest.raises(ValueError, match="one byte per pixel"):
        await composite_rgba(doc, codec)


async def test_original_compositor_decoded_rgba_matrix():
    root = os.getenv("MOLECULE_TEST_COMPOSITOR_JS_DIR")
    if not root or not shutil.which("node"):
        pytest.skip("Published compositor comparison is opt-in")
    script = """
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import fs from 'node:fs';
const {compositeRgba} = await import(pathToFileURL(join(process.argv[1],'node_modules/@molecule/api-image-compositor/dist/compositeRgba.js')));
const doc = JSON.parse(fs.readFileSync(0,'utf8'));
for (const layer of doc.layers) {
  if (layer.src) layer.src = Buffer.from(layer.src);
  if (layer.mask) layer.mask.data = Buffer.from(layer.mask.data);
}
const raster = await compositeRgba(doc, {decode: data=>({data,width:2,height:2})});
process.stdout.write(raster.data.toString('hex'));
"""
    doc = _document()
    actual = await composite_rgba(doc, RawFixture())
    completed = await asyncio.to_thread(
        subprocess.run,
        ["node", "--input-type=module", "-e", script, root],
        input=json.dumps(doc, default=list),
        text=True,
        capture_output=True,
        check=True,
        timeout=20,
    )
    assert actual.data.hex() == completed.stdout


def test_image_composite_http_decodes_node_buffers_and_returns_requested_format():
    image = pytest.importorskip("PIL.Image")
    from molecule_api.bonds.pillow_raster import PillowRasterCodec

    source = BytesIO()
    image.new("RGBA", (2, 2), "#0a4588").save(source, "PNG")
    node_buffer = {"type": "Buffer", "data": list(source.getvalue())}

    async def validate(doc, options):
        if doc["width"] > 15:
            raise ValueError("Fixture dimensions exceed the approved limit")

    app = FastAPI()
    app.add_api_route(
        "/render",
        create_image_composite_handler(
            raster=PillowRasterCodec(), filename="fixture", validate=validate
        ),
        methods=["POST"],
    )
    client = TestClient(app)
    doc = {
        "width": 3,
        "height": 3,
        "layers": [{"kind": "image", "src": node_buffer, "position": {"x": 0, "y": 0}}],
    }
    response = client.post(
        "/render",
        json={"document": doc, "options": {"format": "webp", "resize": {"width": 4}}},
    )
    assert (
        response.status_code == 200 and response.headers["content-type"] == "image/webp"
    )
    assert (
        response.headers["content-disposition"] == 'attachment; filename="fixture.webp"'
    )
    with image.open(BytesIO(response.content)) as result:
        assert result.size == (4, 3)
    assert client.post("/render", json={"doc": {**doc, "width": 16}}).json() == {
        "error": "Fixture dimensions exceed the approved limit"
    }
    assert client.post(
        "/render", json={"doc": {**doc, "layers": [{"kind": "unrecognized"}]}}
    ).json() == {"error": "doc.layers contains a malformed layer"}
    assert (
        client.post(
            "/render", json={"doc": doc, "options": {"format": "svg"}}
        ).status_code
        == 400
    )
