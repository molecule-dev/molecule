"""Check QR wire formats and compare with the published TypeScript encoder."""

import asyncio
import base64
import json
import os
import random
import shutil
import struct
import subprocess
import zlib
from pathlib import Path
from xml.etree import ElementTree

import pytest

pytest.importorskip("qrcode")

from molecule_api.qr_code import (
    PNG_CONTENT_TYPE,
    SVG_CONTENT_TYPE,
    build_matrix,
    create_qr_code_handler,
    generate_qr_code,
    parse_color,
)


async def test_qr_formats_matrix_dimensions_and_validation():
    matrix = build_matrix("TICKET-1234", "H", 3)
    assert matrix.module_count == 25 and matrix.margin == 3
    assert matrix.is_dark(0, 0) and not matrix.is_dark(1, 1)
    with pytest.raises(IndexError):
        matrix.is_dark(-1, 0)
    with pytest.raises(ValueError, match="non-empty"):
        build_matrix("")
    with pytest.raises(ValueError, match="margin"):
        build_matrix("ticket", margin=float("nan"))
    assert parse_color(" a3C ") == (170, 51, 204)
    with pytest.raises(ValueError, match="Unsupported color"):
        parse_color("red")

    value = "TICKET-1234"
    svg = await generate_qr_code(value, {"size": 84, "fgColor": '<&">'})
    assert isinstance(svg, str) and "&lt;&amp;&quot;&gt;" in svg
    root = ElementTree.fromstring(svg)
    assert root.attrib["width"] == "84"
    assert root[-1].attrib["fill"] == '<&">'
    data_url = await generate_qr_code(
        value, {"size": 84, "fgColor": '<&">', "format": "dataUrl"}
    )
    prefix = f"data:{SVG_CONTENT_TYPE};base64,"
    assert isinstance(data_url, str) and data_url.startswith(prefix)
    assert base64.b64decode(data_url[len(prefix) :]).decode() == svg
    png = await generate_qr_code(value, {"format": "png", "size": 83})
    assert isinstance(png, bytes) and png.startswith(b"\x89PNG\r\n\x1a\n")
    assert struct.unpack(">II", png[16:24]) == (83, 83)
    small = await generate_qr_code(value, {"format": "png", "size": 1})
    assert isinstance(small, bytes) and struct.unpack(">II", small[16:24]) == (25, 25)


class _Response:
    def __init__(self):
        self.headers = {}
        self.status = None
        self.body = None

    def set_header(self, name, value):
        self.headers[name] = value

    def set_status(self, status):
        self.status = status

    def send_text(self, body):
        self.body = body

    send_buffer = send_json = send_text


async def test_qr_handler_checks_input_and_emits_content_headers():
    async def validate(value):
        if value == "blocked":
            raise ValueError("Ticket not found")

    handler = create_qr_code_handler(validate=validate, default_size=90, max_size=128)
    for request, message in (
        ({}, "Missing path parameter `:value`."),
        ({"params": {"value": "blocked"}}, "Ticket not found"),
        (
            {"params": {"value": "ok"}, "query": {"size": "Infinity"}},
            "size must be a positive number",
        ),
        (
            {"params": {"value": "ok"}, "query": {"size": "1_024"}},
            "size must be a positive number",
        ),
        (
            {"params": {"value": "ok"}, "query": {"size": "\x1c75"}},
            "size must be a positive number",
        ),
        ({"params": {"value": "ok"}, "query": {"size": "129"}}, "size must be ≤ 128"),
        (
            {"params": {"value": "ok"}, "query": {"margin": "-1"}},
            "margin must be a non-negative number",
        ),
    ):
        output = _Response()
        await handler(request, output)
        assert output.status == 400 and output.body == {"error": message}
    output = _Response()
    await handler({"params": {"value": "TICKET%2F17"}}, output)
    expected = await generate_qr_code("TICKET/17", {"format": "png", "size": 90})
    assert output.status == 200 and output.body == expected
    assert output.headers == {
        "Content-Type": PNG_CONTENT_TYPE,
        "Content-Length": str(len(output.body)),
    }
    output = _Response()
    await handler(
        {"params": {"value": "%XX"}, "query": {"format": ["svg", "png"]}}, output
    )
    assert output.body == await generate_qr_code("%XX", {"size": 90})
    assert output.headers["Content-Type"] == SVG_CONTENT_TYPE
    output = _Response()
    await handler(
        {"params": {"value": "%XX"}, "query": {"format": "svg", "size": "\ufeff0x40"}},
        output,
    )
    assert output.body == await generate_qr_code("%XX", {"size": 64})
    output = _Response()
    await create_qr_code_handler(max_size=32, default_format="svg")(
        {"params": {"value": "fixture"}}, output
    )
    assert output.body == await generate_qr_code("fixture")


@pytest.mark.skipif(
    not shutil.which("node") or not os.getenv("MOLECULE_TEST_QR_JS_DIR"),
    reason="Published TypeScript QR oracle is opt-in",
)
async def test_qr_reproduces_published_typescript_matrix_svg_and_png_pixels():
    cases = [
        ("0987654321", {"errorCorrection": "L", "format": "svg"}),
        ("TICKET-1234", {"errorCorrection": "H", "format": "png", "size": 73}),
        ("https://example.com/molecule?value=%25", {"size": 384, "margin": 4}),
        ("😀 café Ą 道", {"errorCorrection": "Q", "format": "dataUrl", "margin": 1}),
        (
            "1290" * 33,
            {"errorCorrection": "M", "format": "png", "size": 30, "fgColor": "ffaabb"},
        ),
        (
            "larger version " * 55,
            {"errorCorrection": "Q", "format": "svg", "size": 74.5, "margin": 2.5},
        ),
        ("fractional size", {"size": 1e-7, "margin": 1e-7}),
        ("decimal size", {"size": 1e-6}),
        ("fractional pixel dimensions", {"size": 65.5, "format": "png"}),
        ("fractional quiet margin", {"size": 69, "margin": 1.1, "format": "png"}),
        ("natural fractional size", {"size": 3.5, "margin": 1.3, "format": "png"}),
    ]
    samples = random.Random(1729)
    alphabet = "ABCDEFGHIJKLMNOPQ3456789:;,!/abcé中😀"
    cases.extend(
        (
            "".join(samples.choices(alphabet, k=length)),
            {
                "errorCorrection": correction,
                "format": "png" if length % 2 else "svg",
                "margin": margin,
                "size": size,
            },
        )
        for correction in ("L", "M", "Q", "H")
        for length, margin, size in (
            (1, 0, 128),
            (16, 2, 16),
            (33, 4, 40),
            (96, 3, 72),
            (201, 1.5, 65.5),
            (320, 5, 98),
            (585, 2, 74),
        )
    )
    script = """
import {buildMatrix, generateQrCode} from '@molecule/api-qr-code'
const inputs = JSON.parse(process.argv[1]);
const fixtures = await Promise.all(inputs.map(async ([value, options]) => {
  const matrix = buildMatrix(value, options.errorCorrection, options.margin);
  const modules = Array.from({length: matrix.moduleCount}, (_, row) =>
    Array.from({length: matrix.moduleCount}, (_, col) => +matrix.isDark(row, col)));
  const rendered = await generateQrCode(value, options);
  return [modules, Buffer.isBuffer(rendered) ? rendered.toString('base64') : rendered];
}));
console.log(JSON.stringify(fixtures));
"""
    results = await asyncio.to_thread(
        subprocess.run,
        [shutil.which("node"), "--input-type=module", "-e", script, json.dumps(cases)],
        cwd=Path(os.environ["MOLECULE_TEST_QR_JS_DIR"]),
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    for (value, options), (modules, expected) in zip(
        cases, json.loads(results.stdout), strict=True
    ):
        matrix = build_matrix(
            value, options.get("errorCorrection", "M"), options.get("margin", 2)
        )
        assert matrix.modules == tuple(map(bytes, modules)), (len(value), options)
        result = await generate_qr_code(value, options)
        if isinstance(result, bytes):
            other = base64.b64decode(expected)
            assert result[:33] == other[:33]
            # Compare scanlines because Python and Node can bundle different zlib releases.
            length = struct.unpack(">I", result[33:37])[0]
            other_length = struct.unpack(">I", other[33:37])[0]
            assert result[37:41] == other[37:41] == b"IDAT"
            assert zlib.decompress(result[41 : 41 + length]) == zlib.decompress(
                other[41 : 41 + other_length]
            ), (value, options)
        else:
            assert result == expected
