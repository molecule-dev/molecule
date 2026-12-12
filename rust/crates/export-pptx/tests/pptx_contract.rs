use std::{
    io::{Cursor, Read},
    process::Command,
};

use molecule_api_export_pptx::{
    CONTENT_TYPE, Deck, Error, Options, export_pptx, sanitize_filename,
};
use serde_json::json;
use zip::ZipArchive;

const PIXEL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WZ1sAAAAASUVORK5CYII=";

#[tokio::test]
async fn pptx_exports_ordered_shapes_text_charts_notes_and_inline_media() {
    let pptx = export_pptx(
        &example(),
        Options {
            filename: Some(" rust:demo  .pptx "),
            resolver: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(pptx.filename, "rust demo .pptx");
    assert_eq!(pptx.content_type, CONTENT_TYPE);
    let mut archive = ZipArchive::new(Cursor::new(pptx.buffer)).unwrap();
    let slide = read(&mut archive, "ppt/slides/slide1.xml");
    assert!(slide.contains("Hello &amp; café"));
    assert!(slide.contains("sz=\"1950\" b=\"1\""));
    assert!(slide.contains("prst=\"roundRect\""));
    assert!(slide.contains("descr=\"One pixel\""));
    assert!(slide.contains("<p:bg>"));
    let text = slide.find("Text 2").unwrap();
    let shape = slide.find("Shape 3").unwrap();
    let image = slide.find("Image 4").unwrap();
    let chart = slide.find("Chart 5").unwrap();
    assert!(text < shape && shape < image && image < chart);
    let draw = read(&mut archive, "ppt/charts/chart1.xml");
    assert!(draw.contains("<c:barChart>"));
    assert!(draw.contains("<c:v>5</c:v>"));
    assert!(draw.contains("East &amp; North"));
    let notes = read(&mut archive, "ppt/notesSlides/notesSlide1.xml");
    assert!(notes.contains("Speaker notes &amp; details"));
    let presentation = read(&mut archive, "ppt/presentation.xml");
    assert!(presentation.contains("cx=\"9144000\" cy=\"6858000\""));
    let properties = read(&mut archive, "docProps/core.xml");
    assert!(properties.contains("<dc:creator>Rust testing</dc:creator>"));
    assert!(archive.by_name("ppt/media/image1.png").unwrap().size() > 32);
}

#[tokio::test]
async fn pptx_links_editable_workbooks_for_bar_line_and_pie_charts() {
    let series = json!([
        {"name":"rust-Grades","data":[{"label":"rust-Apr","value":1.25},{"label":"rust-May","value":7.5}]},
        {"name":"rust-Review","data":[{"label":"rust-Apr","value":3},{"label":"rust-Jun","value":-4}]}
    ]);
    let elements = ["bar", "line", "pie"]
        .map(|chart| json!({"kind":"chart","chart":chart,"x":1,"y":1,"w":4,"h":3,"series":series}));
    let deck: Deck = serde_json::from_value(json!({"slides":[{"elements":elements}]})).unwrap();
    let output = export_pptx(&deck, Options::default()).await.unwrap();
    let mut presentation = ZipArchive::new(Cursor::new(output.buffer)).unwrap();
    let types = read(&mut presentation, "[Content_Types].xml");
    assert!(types.contains(r#"Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet""#));
    for (index, kind) in ["barChart", "lineChart", "pieChart"]
        .into_iter()
        .enumerate()
    {
        let chart_id = index + 1;
        let chart = read(
            &mut presentation,
            &format!("ppt/charts/chart{chart_id}.xml"),
        );
        assert!(chart.contains(&format!("<c:{kind}>")));
        assert!(chart.contains(r#"<c:externalData r:id="rId1"><c:autoUpdate val="0"/>"#));
        assert!(chart.contains("<c:f>Sheet1!$A$2:$A$3</c:f>"));
        assert!(chart.contains("<c:f>Sheet1!$B$1</c:f>"));
        assert!(chart.contains("<c:f>Sheet1!$B$2:$B$3</c:f>"));
        assert_eq!(chart.contains("<c:f>Sheet1!$C$2:$C$3</c:f>"), index != 2);
        let name = format!("Microsoft_Excel_Worksheet{chart_id}.xlsx");
        let relation = read(
            &mut presentation,
            &format!("ppt/charts/_rels/chart{chart_id}.xml.rels"),
        );
        assert!(relation.contains(&format!(r#"/package" Target="../embeddings/{name}""#)));
        let mut workbook = Vec::new();
        presentation
            .by_name(&format!("ppt/embeddings/{name}"))
            .unwrap()
            .read_to_end(&mut workbook)
            .unwrap();
        let mut spreadsheet = ZipArchive::new(Cursor::new(workbook)).unwrap();
        assert!(read(&mut spreadsheet, "xl/workbook.xml").contains(r#"sheet name="Sheet1""#));
        let cells = read(&mut spreadsheet, "xl/worksheets/sheet1.xml");
        assert!(
            cells
                .contains(r#"<c r="B1" t="inlineStr"><is><t xml:space="preserve">rust-Grades</t>"#)
        );
        assert!(
            cells.contains(r#"<c r="A3" t="inlineStr"><is><t xml:space="preserve">rust-May</t>"#)
        );
        assert!(cells.contains(r#"<c r="B2"><v>1.25</v></c>"#));
        assert_eq!(cells.contains(r#"<c r="C3"><v>-4</v></c>"#), index != 2);
    }
}

#[tokio::test]
async fn pptx_refuses_unresolved_or_spoofed_images_and_unsafe_filenames() {
    let base = json!({"slides":[{"elements":[
        {"kind":"image","x":0,"y":0,"w":1,"h":1,"src":"rust-asset.png"}
    ]}]});
    let deck: Deck = serde_json::from_value(base.clone()).unwrap();
    assert_eq!(
        export_pptx(&deck, Options::default()).await.err(),
        Some(Error::UnresolvedImage)
    );
    let mut invalid = base;
    invalid["slides"][0]["elements"][0] = json!({
        "kind":"image","x":0,"y":0,"w":1,"h":1,"mimeType":"image/png","buffer":[0,1,2,3]
    });
    let deck: Deck = serde_json::from_value(invalid).unwrap();
    assert_eq!(
        export_pptx(&deck, Options::default()).await.err(),
        Some(Error::InvalidImage)
    );
    assert_eq!(sanitize_filename("\0/\n"), "deck.pptx");
    assert_eq!(
        sanitize_filename("Quarterly: Summary.PPTX"),
        "Quarterly Summary.PPTX"
    );
}

#[tokio::test]
#[ignore = "requires the independent Python PowerPoint document reader"]
async fn pptx_live_reader_opens_the_export_and_recognizes_notes_chart_and_media() {
    let deck = export_pptx(&example(), Options::default()).await.unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let path = scratch.path().join("rust-export.pptx");
    std::fs::write(&path, deck.buffer).unwrap();
    let code = r#"
import sys
from io import BytesIO
from xml.etree import ElementTree
from zipfile import ZipFile
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE
deck = Presentation(sys.argv[1])
assert len(deck.slides) == 2
assert (deck.slide_width, deck.slide_height) == (9144000, 6858000)
slide = deck.slides[0]
assert len(slide.shapes) == 4
assert "Hello & café" in slide.shapes[0].text
assert slide.shapes[2].shape_type == MSO_SHAPE_TYPE.PICTURE
assert slide.shapes[2].image.ext == "png"
assert slide.shapes[3].has_chart
chart = slide.shapes[3].chart
assert chart.series[0].values == (5.0,)
with ZipFile(BytesIO(chart.part.chart_workbook.xlsx_part.blob)) as book:
    worksheet = ElementTree.fromstring(book.read("xl/worksheets/sheet1.xml"))
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    assert worksheet.findtext(".//s:c[@r='A2']/s:is/s:t", namespaces=ns) == "East & North"
    assert worksheet.findtext(".//s:c[@r='B2']/s:v", namespaces=ns) == "5"
assert "Speaker notes & details" in slide.notes_slide.notes_text_frame.text
assert deck.core_properties.author == "Rust testing"
"#;
    let process = Command::new("python3")
        .current_dir(scratch.path())
        .args(["-c", code])
        .arg(path)
        .status()
        .unwrap();
    assert!(process.success());
}

fn read(archive: &mut ZipArchive<Cursor<Vec<u8>>>, path: &str) -> String {
    let mut xml = String::new();
    archive
        .by_name(path)
        .unwrap()
        .read_to_string(&mut xml)
        .unwrap();
    xml
}

fn example() -> Deck {
    serde_json::from_value(json!({
        "title":"Rust fixture","author":"Rust testing","subject":"Export test","company":"Molecule",
        "slides":[
            {"layout":"standard","background":"#ddeeff","notes":"Speaker notes & details","elements":[
                {"kind":"text","x":0.5,"y":0.4,"w":4,"h":0.65,"body":"Hello & café\nSecond line","fontSize":19.5,"bold":true,"align":"center"},
                {"kind":"shape","x":0.5,"y":1.2,"w":2,"h":1,"shape":"roundedRect","fill":"#ccddee","line":"334455","rectRadius":0.3},
                {"kind":"image","x":3,"y":1,"w":1,"h":1,"data":PIXEL,"altText":"One pixel"},
                {"kind":"chart","x":4.5,"y":1.6,"w":4,"h":3,"chart":"bar","title":"Rust chart","series":[
                    {"name":"Synthetic values","data":[{"label":"East & North","value":5}]}
                ]}
            ]},
            {"layout":"widescreen","elements":[]}
        ]
    })).unwrap()
}

#[tokio::test]
async fn pptx_route_returns_download_headers_and_refuses_unresolved_asset_sources() {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use molecule_api_export_pptx::http::ExportRoute;
    use tower::ServiceExt;

    let router = ExportRoute::default().router();
    let request = |body: serde_json::Value| {
        router.clone().oneshot(
            Request::post("/export/pptx")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
    };
    let response = request(json!({"deck":example(),"options":{"filename":"Rust: report"}}))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], CONTENT_TYPE);
    assert_eq!(
        response.headers()["content-disposition"],
        "attachment; filename=\"Rust report.pptx\""
    );
    let length = response.headers()["content-length"]
        .to_str()
        .unwrap()
        .parse::<usize>()
        .unwrap();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(bytes.len(), length);
    assert!(bytes.starts_with(b"PK\x03\x04"));

    for (body, message) in [
        (
            json!({"deck":{"slides":42}}),
            "deck.slides must be an array",
        ),
        (
            json!({"deck":{"slides":[]},"options":{"filename":1}}),
            "options.filename must be a string",
        ),
        (
            json!({"slides":[{"elements":[{"kind":"image","x":0,"y":0,"w":1,"h":1,"src":"rust-example.png"}]}]}),
            "Image elements must carry their bytes (`data`). This handler does not read a `src` path or URL.",
        ),
    ] {
        let response = request(body).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            json!({"error":message})
        );
    }
}

#[tokio::test]
async fn pptx_image_safety_layout_shape_defaults_and_route_hooks() {
    use std::sync::{Arc, Mutex};

    use async_trait::async_trait;
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use base64::{Engine, engine::general_purpose::STANDARD};
    use molecule_api_export_pptx::{
        BlockedFormat, ImageResolver, ImageSource, PPTX_CONTENT_TYPE, ResolvedImage,
        assert_safe_image_format, blocked_format_from_label,
        http::{ExportRoute, Validator},
        sniff_blocked_format, sniff_image_mime,
    };
    use tower::ServiceExt;

    assert_eq!(PPTX_CONTENT_TYPE, CONTENT_TYPE);

    // 1. Magic-number and label sniffing parity with imageSafety.ts.
    let icns = [0x69, 0x63, 0x6e, 0x73, 0, 0, 0, 16, 0, 0, 0, 0];
    let jxl_naked = [0xff, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    let mut jxl_box = vec![0, 0, 0, 0x18];
    jxl_box.extend_from_slice(b"ftypjxl ");
    let mut heic_box = vec![0, 0, 0, 0x18];
    heic_box.extend_from_slice(b"ftypheic");
    let png_bytes = STANDARD
        .decode(PIXEL.strip_prefix("data:image/png;base64,").unwrap())
        .unwrap();
    let svg_bytes = b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>";
    let gif_bytes = b"GIF89a\x01\x00\x01\x00\x00\x00\x00;";

    assert_eq!(sniff_blocked_format(&icns), Some(BlockedFormat::Icns));
    assert_eq!(sniff_blocked_format(&jxl_naked), Some(BlockedFormat::Jxl));
    assert_eq!(sniff_blocked_format(&jxl_box), Some(BlockedFormat::Jxl));
    assert_eq!(sniff_blocked_format(&heic_box), Some(BlockedFormat::Heif));
    assert_eq!(sniff_blocked_format(&png_bytes), None);
    assert_eq!(sniff_blocked_format(&[0x69, 0x63]), None);

    assert_eq!(
        blocked_format_from_label("image/heic"),
        Some(BlockedFormat::Heif)
    );
    assert_eq!(
        blocked_format_from_label("https://cdn.example.com/logo.icns"),
        Some(BlockedFormat::Icns)
    );
    assert_eq!(
        blocked_format_from_label("/assets/photo.HEIC"),
        Some(BlockedFormat::Heif)
    );
    assert_eq!(
        blocked_format_from_label("https://example.com/heifer-farm.png"),
        None
    );

    assert_eq!(
        assert_safe_image_format(Some(&heic_box), Some("image/png"), None),
        Err(Error::InvalidImage)
    );
    assert_eq!(sniff_image_mime(&png_bytes), Some("image/png"));
    assert_eq!(sniff_image_mime(svg_bytes), Some("image/svg+xml"));
    assert_eq!(sniff_image_mime(gif_bytes), Some("image/gif"));

    // 2. Bare `image/png;base64,...` data URI, SVG embedding, layout from second slide,
    //    shape lineWidth-without-line black fallback, and rectRadius ignored on non-roundedRect.
    let bare_png = PIXEL.strip_prefix("data:").unwrap();
    let deck: Deck = serde_json::from_value(json!({
        "title": "Q1 Café",
        "slides": [
            {
                "elements": [
                    {"kind": "image", "x": 0, "y": 0, "w": 1, "h": 1, "data": bare_png},
                    {"kind": "image", "x": 1, "y": 0, "w": 1, "h": 1, "buffer": svg_bytes.to_vec(), "mimeType": "image/svg+xml"},
                    {"kind": "shape", "x": 2, "y": 0, "w": 2, "h": 1, "shape": "rect", "lineWidth": 3.0, "rectRadius": 0.4}
                ]
            },
            {
                "layout": "standard",
                "elements": []
            }
        ]
    }))
    .unwrap();
    let exported = export_pptx(&deck, Options::default()).await.unwrap();
    let mut zip = ZipArchive::new(Cursor::new(exported.buffer)).unwrap();
    let presentation = read(&mut zip, "ppt/presentation.xml");
    // Second slide's `standard` layout wins because first slide omitted `layout`.
    assert!(presentation.contains(r#"cx="9144000" cy="6858000""#));
    let types = read(&mut zip, "[Content_Types].xml");
    assert!(types.contains(r#"Extension="svg" ContentType="image/svg+xml""#));
    let slide1 = read(&mut zip, "ppt/slides/slide1.xml");
    assert!(slide1.contains(
        r#"<a:ln w="38100"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>"#
    ));
    assert!(!slide1.contains(r#"<a:gd name="adj""#));

    // 3. Resolver returning PNG for `.heic` src succeeds; returning GIF overrides `mimeType: "image/png"`;
    //    returning HEIF bytes or `data:image/heic;base64,...` fails.
    struct FixedResolver {
        response: fn(&str) -> ResolvedImage,
        seen: Arc<Mutex<Vec<String>>>,
    }
    #[async_trait]
    impl ImageResolver for FixedResolver {
        async fn resolve(
            &self,
            source: &str,
            _image: &ImageSource,
        ) -> Result<ResolvedImage, Error> {
            self.seen.lock().unwrap().push(source.to_owned());
            Ok((self.response)(source))
        }
    }

    let seen = Arc::new(Mutex::new(Vec::new()));
    let png_resolver = FixedResolver {
        response: |_| {
            ResolvedImage::Bytes(
                STANDARD
                    .decode(PIXEL.strip_prefix("data:image/png;base64,").unwrap())
                    .unwrap(),
            )
        },
        seen: seen.clone(),
    };
    let src_deck: Deck = serde_json::from_value(json!({
        "slides": [{"elements": [{"kind": "image", "x": 0, "y": 0, "w": 1, "h": 1, "src": "https://cdn.example.com/a.heic"}]}]
    }))
    .unwrap();
    assert!(
        export_pptx(
            &src_deck,
            Options {
                filename: None,
                resolver: Some(&png_resolver),
            }
        )
        .await
        .is_ok()
    );
    assert_eq!(
        *seen.lock().unwrap(),
        vec!["https://cdn.example.com/a.heic"]
    );

    let gif_resolver = FixedResolver {
        response: |_| ResolvedImage::Bytes(b"GIF89a\x01\x00\x01\x00\x00\x00\x00;".to_vec()),
        seen: Arc::new(Mutex::new(Vec::new())),
    };
    let mislabelled_src: Deck = serde_json::from_value(json!({
        "slides": [{"elements": [{"kind": "image", "x": 0, "y": 0, "w": 1, "h": 1, "src": "asset:gif", "mimeType": "image/png"}]}]
    }))
    .unwrap();
    let gif_export = export_pptx(
        &mislabelled_src,
        Options {
            filename: None,
            resolver: Some(&gif_resolver),
        },
    )
    .await
    .unwrap();
    let mut gif_zip = ZipArchive::new(Cursor::new(gif_export.buffer)).unwrap();
    assert!(gif_zip.by_name("ppt/media/image1.gif").is_ok());

    let heif_uri_resolver = FixedResolver {
        response: |_| {
            ResolvedImage::DataUri(format!(
                "data:image/heic;base64,{}",
                PIXEL.strip_prefix("data:image/png;base64,").unwrap()
            ))
        },
        seen: Arc::new(Mutex::new(Vec::new())),
    };
    assert_eq!(
        export_pptx(
            &src_deck,
            Options {
                filename: None,
                resolver: Some(&heif_uri_resolver),
            }
        )
        .await
        .err(),
        Some(Error::InvalidImage)
    );

    // 4. HTTP ExportRoute with custom validator, image resolver, and non-ASCII filename encoding.
    struct SlideLimitValidator;
    #[async_trait]
    impl Validator for SlideLimitValidator {
        async fn check(&self, deck: &Deck, _filename: Option<&str>) -> Result<(), String> {
            if deck.slides.len() > 1 {
                return Err("Too many slides".to_owned());
            }
            Ok(())
        }
    }

    let router = ExportRoute::default()
        .with_validator(Arc::new(SlideLimitValidator))
        .with_image_resolver(Arc::new(FixedResolver {
            response: |_| {
                ResolvedImage::Bytes(
                    STANDARD
                        .decode(PIXEL.strip_prefix("data:image/png;base64,").unwrap())
                        .unwrap(),
                )
            },
            seen: Arc::new(Mutex::new(Vec::new())),
        }))
        .router();

    let rejected = router
        .clone()
        .oneshot(
            Request::post("/export/pptx")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({"slides": [{"elements": []}, {"elements": []}]}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::BAD_REQUEST);
    let err_body = to_bytes(rejected.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&err_body).unwrap(),
        json!({"error": "Too many slides"})
    );

    let ok = router
        .oneshot(
            Request::post("/export/pptx")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "title": "Q1 Café",
                        "slides": [{"elements": [{"kind": "image", "x": 0, "y": 0, "w": 1, "h": 1, "src": "assets:logo.png"}]}]
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    assert_eq!(
        ok.headers()["content-disposition"],
        "attachment; filename=\"Q1 Caf%C3%A9.pptx\""
    );
}
