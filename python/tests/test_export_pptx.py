"""Read the generated OOXML and check the server-side image boundary."""

import base64
import io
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
