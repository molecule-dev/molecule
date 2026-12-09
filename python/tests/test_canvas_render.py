"""Canvas vector interoperability, native raster output, and ASGI downloads."""

import io
import json
import shutil
import subprocess
from base64 import b64encode
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from molecule_api.canvas_render import (
    CanvasDocument,
    create_canvas_render_handler,
    render_pdf,
    render_png,
    render_svg,
)

VECTOR: CanvasDocument = {
    "width": 60,
    "height": 40,
    "background": "#abc",
    "layers": [
        {
            "kind": "rect",
            "x": 3,
            "y": 4,
            "width": 20,
            "height": 8,
            "radius": 2,
            "fill": "#040",
        },
        {"kind": "ellipse", "x": 1, "y": 2, "width": 6.4, "height": 8, "stroke": "red"},
        {"kind": "line", "x1": 1, "y1": 2, "x2": 3, "y2": 4, "stroke": "#abc"},
        {"kind": "path", "d": "M0 0 Q2 4 5 6 Z", "fill": "green"},
        {
            "kind": "group",
            "x": 6,
            "scaleX": 2,
            "opacity": 0.5,
            "children": [
                {
                    "kind": "text",
                    "text": '<sample> & "quote"',
                    "x": 2,
                    "y": 8,
                    "fontSize": 7,
                    "fontWeight": 600,
                    "italic": True,
                    "align": "center",
                    "baseline": "top",
                },
            ],
        },
        {
            "kind": "image",
            "x": 0,
            "y": 0,
            "width": 5,
            "height": 5,
            "src": "https://example.test/image?a=1&b=2",
        },
    ],
}


def test_svg_and_ascii_pdf_match_typescript(tmp_path):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/utilities/canvas-render/src"
    )
    if node is None or not source.is_dir():
        pytest.skip("Requires Node.js and the public canvas source")
    for module in ("renderSvg", "renderPdf"):
        text = (
            (source / f"{module}.ts")
            .read_text()
            .replace("./renderSvg.js", "./renderSvg.ts")
        )
        (tmp_path / f"{module}.ts").write_text(text)
    script = """
import { readFileSync } from 'node:fs'
const { doc, options } = JSON.parse(readFileSync(0, 'utf8'))
const {renderSvg} = await import(process.argv[1] + '/renderSvg.ts')
const {renderPdf} = await import(process.argv[1] + '/renderPdf.ts')
console.log(JSON.stringify([renderSvg(doc, options).toString('hex'), renderPdf(doc, options).toString('hex')]))
"""
    sizing = {"width": 80, "height": 53}
    observed = subprocess.run(
        [node, "--input-type=module", "-e", script, tmp_path.as_uri()],
        input=json.dumps({"doc": VECTOR, "options": sizing}),
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    svg = render_svg(VECTOR, {"format": "svg", **sizing})
    pdf = render_pdf(VECTOR, {"format": "pdf", **sizing})
    assert [svg.hex(), pdf.hex()] == json.loads(observed.stdout)


async def test_png_dpi_transforms_and_inline_image():
    pytest.importorskip("pyvips")
    image = pytest.importorskip("PIL.Image")
    source = io.BytesIO()
    image.new("RGB", (2, 2), "blue").save(source, format="PNG")
    raster: CanvasDocument = {
        "width": 40,
        "height": 24,
        "background": "#ffffff",
        "layers": [
            {
                "kind": "group",
                "x": 4,
                "y": 2,
                "children": [
                    {
                        "kind": "rect",
                        "x": 0,
                        "y": 0,
                        "width": 10,
                        "height": 10,
                        "fill": "#ff0000",
                    }
                ],
            },
            {
                "kind": "image",
                "x": 15,
                "y": 0,
                "width": 2,
                "height": 2,
                "buffer": source.getvalue(),
            },
        ],
    }
    output = await render_png(
        raster, {"format": "png", "width": 40, "height": 12, "dpi": 2}
    )
    decoded = image.open(io.BytesIO(output)).convert("RGB")
    assert decoded.size == (80, 24)
    assert decoded.getpixel((12, 3)) == (255, 0, 0)
    assert decoded.getpixel((63, 1)) == (0, 0, 255)
    with pytest.raises(ValueError, match="inline raster"):
        await render_png(VECTOR, {"format": "png"})
    with pytest.raises(ValueError, match="raster limit"):
        await render_png(raster, {"format": "png", "dpi": 100_000})


async def test_managed_canvas_matches_native_png_and_http_contract(
    monkeypatch, run_original_provider
):
    import os
    from hashlib import sha256

    packages = os.getenv("MOLECULE_TEST_CANVAS_JS_DIR")
    if not packages:
        pytest.skip("The pinned Node canvas runtime is required")
    monkeypatch.setenv("CANVAS_NODE_PACKAGES", packages)
    image = pytest.importorskip("PIL.Image")
    source = io.BytesIO()
    image.new("RGBA", (3, 2), "#764be9ff").save(source, format="PNG")
    inline = "data:image/png;base64," + b64encode(source.getvalue()).decode("ascii")
    doc = {
        **VECTOR,
        "layers": [
            *VECTOR["layers"][:-1],
            {"kind": "image", "x": 1, "y": 1, "width": 3, "height": 2, "src": inline},
            {
                "kind": "text",
                "x": 10,
                "y": 35,
                "fontFamily": "DejaVu Sans",
                "text": "Éesti ☀",
            },
        ],
    }
    cases = [
        {"doc": doc, "options": {"format": "png", "width": 73, "height": 53, "dpi": 2}},
        {"doc": doc, "options": {"format": "svg", "width": 72}},
        {"doc": doc, "options": {"format": "pdf", "width": 70, "height": 45}},
        None,
        {},
        {"doc": {"width": 10, "height": 10}},
        {"doc": {"width": "10", "height": 10, "layers": []}},
        {"doc": {"width": 10, "height": 10, "layers": []}},
        {"doc": {**doc, "background": 42}, "options": {"format": "png"}},
        {
            "doc": {
                **doc,
                "layers": [{"kind": "image", "x": 0, "y": 0, "width": 2, "height": 2}],
            },
            "options": {"format": "svg"},
        },
        {"doc": doc, "options": {"format": "png", "dpi": "2"}},
    ]
    expected = await run_original_provider(
        "utilities/canvas-render",
        r"""
        const {createHash} = await import('node:crypto');
        const handle = provider.createCanvasRenderHandler({filename:'fixture'});
        const result = [];
        for (const body of data.cases) {
          const response = {headers:{}};
          await handle({body}, {
            setStatus(status) {response.status=status;},
            setHeader(key, value) {response.headers[key.toLowerCase()]=value;},
            sendJson(document) {response.error=document;},
            sendBuffer(buffer) {response.digest=createHash('sha256').update(buffer).digest('hex');},
          });
          result.push(response);
        }
        const {doc, options} = data.cases[0];
        const bufferDoc = {...doc, layers:doc.layers.map(layer => {
          if (layer.kind !== 'image') return layer;
          const {src, ...rest} = layer;
          return {...rest, buffer:Buffer.from(src.split(',')[1], 'base64')};
        })};
        const buffer = await provider.renderPng(bufferDoc, options);
        console.log(JSON.stringify({result,bytes:createHash('sha256').update(buffer).digest('hex')}));
        """,
        {"cases": cases},
        fixtures=(packages,),
    )
    app = FastAPI()
    app.post("/render")(create_canvas_render_handler(filename="fixture"))
    actual = []
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        for body in cases:
            response = await client.post("/render", json=body)
            if response.status_code != 200:
                actual.append(
                    {
                        "status": response.status_code,
                        "headers": {},
                        "error": response.json(),
                    }
                )
                continue
            actual.append(
                {
                    "status": 200,
                    "headers": {
                        name: response.headers[name]
                        for name in (
                            "content-type",
                            "content-disposition",
                            "content-length",
                        )
                    },
                    "digest": sha256(response.content).hexdigest(),
                }
            )
    assert actual == expected["result"]
    buffer_doc = {
        **doc,
        "layers": [
            {
                **{key: value for key, value in layer.items() if key != "src"},
                "buffer": source.getvalue(),
            }
            if layer["kind"] == "image"
            else layer
            for layer in doc["layers"]
        ],
    }
    assert (
        sha256(await render_png(buffer_doc, cases[0]["options"])).hexdigest()
        == expected["bytes"]
    )


async def test_asgi_download_validation_and_pdf_assembly():
    reader = pytest.importorskip("pypdf")
    app = FastAPI()

    async def validate(doc, _options):
        if len(doc["layers"]) == 1:
            raise ValueError("Fixture validator refused this scene")

    app.post("/render")(
        create_canvas_render_handler(filename="scene", validate=validate)
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        unicode_scene = {
            **VECTOR,
            "layers": [
                *VECTOR["layers"],
                {
                    "kind": "text",
                    "x": 0,
                    "y": 0,
                    "text": "Éesti ☀",
                },
            ],
        }
        pdf = await client.post(
            "/render", json={"document": unicode_scene, "options": {"format": "pdf"}}
        )
        assert pdf.status_code == 200
        assert pdf.headers["content-type"] == "application/pdf"
        assert pdf.headers["content-disposition"] == 'attachment; filename="scene.pdf"'
        assert pdf.headers["content-length"] == str(len(pdf.content))
        parsed = reader.PdfReader(io.BytesIO(pdf.content))
        assert len(parsed.pages) == 1
        assert "canvas (7 layers)" in parsed.pages[0].extract_text()
        assert "Éesti ☀".encode() in pdf.content
        invalid = await client.post(
            "/render",
            json={
                "doc": {**VECTOR, "layers": [{"kind": "rect", "x": True}]},
                "options": {"format": "svg"},
            },
        )
        assert invalid.status_code == 400
        refused = await client.post(
            "/render",
            json={
                "doc": {**VECTOR, "layers": VECTOR["layers"][:1]},
                "options": {"format": "svg"},
            },
        )
        assert refused.json() == {"error": "Fixture validator refused this scene"}
