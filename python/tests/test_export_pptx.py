"""Read the generated OOXML and check the server-side image boundary."""

import base64
import io
import os
from xml.etree import ElementTree
from zipfile import ZipFile

import httpx
import pytest
from fastapi import FastAPI
from molecule_api.export_pptx import (
    PPTX_CONTENT_TYPE,
    assert_safe_image_format,
    blocked_format_from_label,
    create_pptx_export_handler,
    export_pptx,
    sanitize_filename,
    sniff_image_mime,
)


def _image():
    image = pytest.importorskip("PIL.Image")
    out = io.BytesIO()
    image.new("RGB", (2, 2), "purple").save(out, format="PNG")
    return out.getvalue()


def test_image_format_boundaries():
    assert sniff_image_mime(_image()) == "image/png"
    assert blocked_format_from_label("logos/example.HEIC") == "heif"
    assert blocked_format_from_label(None) is None
    assert sanitize_filename("  hello / world:*   ") == "hello world.pptx"
    assert sanitize_filename("???") == "deck.pptx"
    with pytest.raises(ValueError, match="ICNS"):
        assert_safe_image_format(data=b"icns", mime_type="image/png")
    with pytest.raises(ValueError, match="JPEG XL"):
        assert_safe_image_format(mime_type="image/jxl")


async def test_editable_slides_charts_metadata_notes_and_images():
    module = pytest.importorskip("pptx")
    png = _image()
    called = []

    async def resolver(source, element):
        called.append((source, element["altText"]))
        return png

    result = await export_pptx(
        {
            "title": "Example: Check",
            "author": "Molecule",
            "subject": "Smoke test",
            "company": "Molecule Dev",
            "slides": [
                {
                    "layout": "standard",
                    "background": "#012345",
                    "notes": "Presentation notes",
                    "elements": [
                        {
                            "x": 1,
                            "y": 1,
                            "w": 4,
                            "h": 1,
                            "kind": "text",
                            "body": "First line\nSecond line",
                            "bold": True,
                            "color": "#123456",
                            "fontSize": 20,
                            "align": "center",
                            "valign": "middle",
                        },
                        {
                            "x": 1,
                            "y": 2,
                            "w": 1,
                            "h": 1,
                            "kind": "shape",
                            "shape": "roundedRect",
                            "fill": "#654321",
                            "line": "#030405",
                            "rectRadius": 0.1,
                        },
                        {
                            "x": 5,
                            "y": 3,
                            "w": 1,
                            "h": 1,
                            "kind": "image",
                            "src": "storage/fixture.png",
                            "altText": "Purple square",
                        },
                        {
                            "x": 1,
                            "y": 4,
                            "w": 2,
                            "h": 2,
                            "kind": "chart",
                            "chart": "bar",
                            "title": "Counts",
                            "series": [
                                {
                                    "name": "Events",
                                    "data": [{"label": "January", "value": 2}],
                                },
                                {
                                    "name": "Users",
                                    "data": [{"label": "February", "value": 4}],
                                },
                            ],
                        },
                    ],
                },
                {"layout": "widescreen", "elements": []},
            ],
        },
        {"resolveImage": resolver},
    )
    assert (
        result["filename"] == "Example Check.pptx"
        and result["contentType"] == PPTX_CONTENT_TYPE
    )
    assert called == [("storage/fixture.png", "Purple square")]
    presentation = module.Presentation(io.BytesIO(result["buffer"]))
    assert len(presentation.slides) == 2
    assert presentation.slide_width.inches == 10
    assert presentation.core_properties.subject == "Smoke test"
    slide = presentation.slides[0]
    assert "Presentation notes" in slide.notes_slide.notes_text_frame.text
    assert slide.shapes[0].text == "First line\nSecond line"
    assert slide.shapes[0].text_frame.paragraphs[0].runs[0].font.bold
    assert slide.shapes[1].fill.fore_color.rgb == (101, 67, 33)
    assert slide.shapes[2].image.blob == png
    assert slide.shapes[2].element.nvPicPr.cNvPr.get("descr") == "Purple square"
    chart = slide.shapes[3].chart
    assert chart.chart_title.text_frame.text == "Counts" and chart.has_legend
    assert [series.name for series in chart.series] == ["Events", "Users"]
    with ZipFile(io.BytesIO(result["buffer"])) as archive:
        properties = ElementTree.fromstring(archive.read("docProps/app.xml"))
        company = properties.find("{*}Company")
        assert company is not None and company.text == "Molecule Dev"


async def test_live_asgi_handles_inline_images_and_refuses_unresolved_sources():
    pytest.importorskip("pptx")
    app = FastAPI()
    app.post("/export")(create_pptx_export_handler())
    image = {"kind": "image", "x": 0, "y": 0, "w": 1, "h": 1}
    uri = "image/png;base64," + base64.b64encode(_image()).decode()

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://localhost"
    ) as client:
        accepted = await client.post(
            "/export",
            json={
                "deck": {
                    "title": "Èesti",
                    "slides": [
                        {"elements": [{**image, "data": uri}]},
                    ],
                }
            },
        )
        assert accepted.status_code == 200
        assert accepted.headers["content-type"] == PPTX_CONTENT_TYPE
        assert (
            accepted.headers["content-disposition"]
            == "attachment; filename*=UTF-8''%C3%88esti.pptx"
        )
        assert accepted.content.startswith(b"PK")
        rejected = await client.post(
            "/export",
            json={"slides": [{"elements": [{**image, "src": "/fixture/unknown.png"}]}]},
        )
        assert rejected.status_code == 400 and "resolver" in rejected.json()["error"]
        blocked = await client.post(
            "/export",
            json={
                "slides": [{"elements": [{**image, "data": "image/heic;base64,YQ=="}]}]
            },
        )
        assert blocked.status_code == 400 and "HEIF" in blocked.json()["error"]


async def test_pptx_matches_original_editable_slide_objects(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_PPTX_JS_DIR")
    if not fixture:
        pytest.skip("The pinned PptxGenJS fixture is required")
    pptx = pytest.importorskip("pptx")
    box = {"x": 1, "y": 0.5, "w": 3, "h": 2}
    png = _image()
    deck = {
        "title": "Planning / Review",
        "author": "Fixture editor",
        "subject": "Office file parity",
        "company": "Molecule Dev",
        "slides": [
            {
                "layout": "widescreen",
                "background": "#F1F2F3",
                "notes": "A note for the presenter.",
                "elements": [
                    {
                        **box,
                        "kind": "text",
                        "body": "Hello\nWorld",
                        "fontFace": "Aptos",
                        "fontSize": 21,
                        "bold": True,
                        "italic": True,
                        "underline": True,
                        "color": "#123456",
                        "align": "right",
                        "valign": "middle",
                    },
                    {
                        **box,
                        "kind": "shape",
                        "shape": "roundedRect",
                        "rectRadius": 0.2,
                        "fill": "#ABCDEF",
                        "line": "#556677",
                        "lineWidth": 2.5,
                    },
                    {
                        **box,
                        "kind": "image",
                        "src": "fixture.png",
                        "altText": "A purple sample",
                    },
                    {
                        **box,
                        "kind": "chart",
                        "chart": "bar",
                        "title": "Count",
                        "series": [
                            {
                                "name": "Quarter",
                                "data": [
                                    {"label": "Peak", "value": 9},
                                    {"label": "Peak", "value": 3},
                                ],
                            }
                        ],
                    },
                    {
                        **box,
                        "kind": "chart",
                        "chart": "pie",
                        "series": [
                            {"name": "First", "data": [{"label": "A", "value": 2}]},
                            {"name": "Second", "data": [{"label": "B", "value": 8}]},
                        ],
                    },
                ],
            },
            {"layout": "standard", "elements": []},
        ],
    }
    reference = await run_original_provider(
        "utilities/export-pptx",
        """
        const result = await provider.exportPptx(data.deck, {
          resolveImage:async () => Buffer.from(data.png, 'base64'),
        });
        process.stdout.write(JSON.stringify({...result, buffer:result.buffer.toString('base64')}));
        """,
        {"deck": deck, "png": base64.b64encode(png).decode()},
        fixtures=(fixture,),
    )
    measured = await export_pptx(deck, {"resolveImage": lambda source, element: png})
    assert measured["filename"] == reference["filename"]
    assert measured["contentType"] == reference["contentType"]

    def read_document(data):
        document = pptx.Presentation(io.BytesIO(data))
        slide = document.slides[0]
        textbox, shape, picture, chart_shape, pie_shape = slide.shapes
        chart = chart_shape.chart
        text = textbox.text_frame
        properties = document.core_properties
        with ZipFile(io.BytesIO(data)) as archive:
            app = ElementTree.fromstring(archive.read("docProps/app.xml"))
            company = app.findtext("{*}Company")
        return {
            "size": (document.slide_width, document.slide_height),
            "slides": len(document.slides),
            "properties": (
                properties.title,
                properties.author,
                properties.subject,
                company,
            ),
            "notes": slide.notes_slide.notes_text_frame.text.strip(),
            "background": str(slide.background.fill.fore_color.rgb),
            "geometry": [
                (item.left, item.top, item.width, item.height) for item in slide.shapes
            ],
            "text": textbox.text,
            "anchor": text.vertical_anchor,
            "alignment": text.paragraphs[0].alignment,
            "font": [
                (
                    run.font.name,
                    run.font.size,
                    str(run.font.color.rgb),
                    run.font.bold,
                    run.font.italic,
                    bool(run.font.underline),
                )
                for paragraph in text.paragraphs
                for run in paragraph.runs
                if run.text
            ],
            "corner": shape.adjustments[0],
            "fill": str(shape.fill.fore_color.rgb),
            "line": (str(shape.line.color.rgb), shape.line.width),
            "picture": (picture.image.blob, picture.element.nvPicPr.cNvPr.get("descr")),
            "chart": (
                chart.chart_type,
                chart.chart_title.text_frame.text,
                chart.has_legend,
                [item.label for item in chart.plots[0].categories],
                [(item.name, item.values) for item in chart.series],
            ),
            "pie": [item.name for item in pie_shape.chart.series],
        }

    assert read_document(measured["buffer"]) == read_document(
        base64.b64decode(reference["buffer"])
    )


async def test_pptx_preserves_svg_and_webp_payloads(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_PPTX_JS_DIR")
    if not fixture:
        pytest.skip("The pinned PptxGenJS fixture is required")
    image = pytest.importorskip("PIL.Image")
    webp = io.BytesIO()
    image.new("RGB", (2, 2), "purple").save(webp, format="WEBP")
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="purple"/></svg>'
    expected = {".svg": svg, ".webp": webp.getvalue()}
    deck = {
        "slides": [
            {
                "elements": [
                    {
                        "kind": "image",
                        "x": 0,
                        "y": 0,
                        "w": 1,
                        "h": 1,
                        "data": f"data:{mime};base64,{base64.b64encode(content).decode()}",
                    }
                    for mime, content in zip(
                        ("image/svg+xml", "image/webp"), expected.values(), strict=True
                    )
                ],
            },
        ],
    }
    reference = await run_original_provider(
        "utilities/export-pptx",
        """
        const result = await provider.exportPptx(data);
        process.stdout.write(JSON.stringify(result.buffer.toString('base64')));
        """,
        deck,
        fixtures=(fixture,),
    )
    generated = await export_pptx(deck)
    for buffer in (generated["buffer"], base64.b64decode(reference)):
        with ZipFile(io.BytesIO(buffer)) as container:
            content_types = ElementTree.fromstring(
                container.read("[Content_Types].xml")
            )
            for extension, original in expected.items():
                names = [
                    name
                    for name in container.namelist()
                    if name.startswith("ppt/media/") and name.endswith(extension)
                ]
                assert [container.read(name) for name in names] == [original]
                assert any(
                    child.get("Extension") == extension[1:]
                    or child.get("PartName") == f"/{names[0]}"
                    for child in content_types
                )
            slide = ElementTree.fromstring(container.read("ppt/slides/slide1.xml"))
            relationships = ElementTree.fromstring(
                container.read("ppt/slides/_rels/slide1.xml.rels")
            )
            targets = {item.get("Id"): item.get("Target") for item in relationships}
            embed = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed"
            vector = slide.find(
                ".//{http://schemas.microsoft.com/office/drawing/2016/SVG/main}svgBlip"
            )
            assert vector is not None and targets[vector.get(embed)].endswith(".svg")
            assert any(
                targets.get(blip.get(embed), "").endswith(".webp")
                for blip in slide.findall(".//{*}blip")
            )
