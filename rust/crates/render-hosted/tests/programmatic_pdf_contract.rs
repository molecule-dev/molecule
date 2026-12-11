use lopdf::{Document, dictionary, text_string};
use molecule_api::{
    http::HttpError,
    pdf::{Margin, Options, PageFormat, PdfProvider, Watermark},
};
use molecule_api_render_hosted::programmatic_pdf::{Config, Font, NativePdf, create_provider};
use serde_json::{Map, json};

#[tokio::test]
async fn native_programmatic_pdf_renders_markup_templates_and_measured_pages() {
    let renderer = NativePdf::new(Config {
        font: Font::Times,
        open: "[[".to_owned(),
        close: "]]".to_owned(),
        ..Config::default()
    })
    .unwrap();
    let context = json!({"customer":{"name":"Rust & <Molecule>"}});
    let output = renderer.render_template(
        "<head><title>Hidden</title></head><h1>Rust invoice</h1><p>[[customer.name]]</p><ol><li>Review</li><li>Ship</li></ol><script>Hidden script</script>",
        context.as_object().unwrap(),
        Some(&Options { format: Some(PageFormat::Letter), landscape: Some(true), ..Options::default() }),
    ).await.unwrap();
    assert!(output.starts_with(b"%PDF-"));
    assert_eq!(renderer.page_count(&output).await.unwrap(), 1);
    let layout = Document::load_mem(&output).unwrap();
    let text = layout.extract_text(&[1]).unwrap();
    assert!(text.contains("Rust invoice"));
    assert!(text.contains("Rust & <Molecule>"));
    assert!(text.contains("1. Review") && text.contains("2. Ship"));
    assert!(!text.contains("Hidden"));
    let trailer = layout
        .get_object(*layout.get_pages().get(&1).unwrap())
        .unwrap()
        .as_dict()
        .unwrap();
    let parent = layout
        .get_dictionary(trailer.get(b"Parent").unwrap().as_reference().unwrap())
        .unwrap();
    let area = parent.get(b"MediaBox").unwrap().as_array().unwrap();
    assert_eq!(area[2].as_float().unwrap(), 792.0);
    assert_eq!(area[3].as_float().unwrap(), 612.0);
    let html = (0..32)
        .map(|index| format!("<p>Rust line {index}</p>"))
        .collect::<String>();
    let margin = Some(Margin {
        left: Some("10pt".into()),
        right: Some("10pt".into()),
        top: Some("10pt".into()),
        bottom: Some("10pt".into()),
    });
    let mut options = Options {
        width: Some("2in".into()),
        height: Some("2in".into()),
        margin,
        ..Options::default()
    };
    let multi = renderer.render_html(&html, Some(&options)).await.unwrap();
    assert!(renderer.page_count(&multi).await.unwrap() > 3);
    options.page_ranges = Some("1, 3".into());
    let pages = renderer.render_html(&html, Some(&options)).await.unwrap();
    assert_eq!(renderer.page_count(&pages).await.unwrap(), 2);
}

#[tokio::test]
async fn native_programmatic_pdf_merges_inherited_resources_and_watermarks_every_page() {
    let renderer = NativePdf::default();
    let first = renderer
        .render_html("<h1>Rust first record</h1>", None)
        .await
        .unwrap();
    let second = renderer
        .render_html("<p>Rust second record</p>", None)
        .await
        .unwrap();
    let merged = renderer.merge(&[&first, &second]).await.unwrap();
    assert_eq!(renderer.page_count(&merged).await.unwrap(), 2);
    let options = Watermark {
        color: Some("#a00123".into()),
        opacity: Some(0.5),
        rotation: Some(0.0),
        font_size: Some(20.0),
    };
    let marked = renderer
        .watermark(&merged, "Rust review copy", Some(&options))
        .await
        .unwrap();
    let mut pdf = Document::load_mem(&marked).unwrap();
    assert!(
        pdf.extract_text(&[1])
            .unwrap()
            .contains("Rust first record")
    );
    assert!(
        pdf.extract_text(&[2])
            .unwrap()
            .contains("Rust second record")
    );
    for page in 1..=2 {
        assert!(
            pdf.extract_text(&[page])
                .unwrap()
                .contains("Rust review copy")
        );
    }
    let info = pdf.add_object(dictionary! {"Title"=>text_string("Rust contract fixture"),"Author"=>text_string("Molecule")});
    pdf.trailer.set("Info", info);
    let mut bytes = Vec::new();
    pdf.save_to(&mut bytes).unwrap();
    let metadata = renderer.metadata(&bytes).await.unwrap();
    assert_eq!(metadata.page_count, 2);
    assert_eq!(metadata.title.as_deref(), Some("Rust contract fixture"));
    assert_eq!(metadata.author.as_deref(), Some("Molecule"));
    assert!(renderer.merge(&[b"not a rust PDF"]).await.is_err());
}

#[tokio::test]
async fn native_programmatic_pdf_handles_empty_inputs_rich_html_headings_styles_rules_and_templates()
 {
    let renderer = create_provider(Config::default()).unwrap();
    assert_eq!(renderer.config().font, Font::Helvetica);

    // Empty HTML renders a valid 1-page PDF with Creator and CreationDate info.
    let blank = renderer.render_html("", None).await.unwrap();
    assert!(blank.starts_with(b"%PDF-"));
    let blank_meta = renderer.metadata(&blank).await.unwrap();
    assert_eq!(blank_meta.page_count, 1);
    assert_eq!(blank_meta.creator.as_deref(), Some("Molecule NativePdf"));
    assert!(blank_meta.creation_date.is_some());

    // Empty merge returns a valid 0-page PDF that can be inspected and re-merged.
    let empty_merged = renderer.merge(&[]).await.unwrap();
    assert!(empty_merged.starts_with(b"%PDF-"));
    assert_eq!(renderer.page_count(&empty_merged).await.unwrap(), 0);
    let combined = renderer.merge(&[&empty_merged, &blank]).await.unwrap();
    assert_eq!(renderer.page_count(&combined).await.unwrap(), 1);

    // Headings h1..h6 use exact point sizes 28, 24, 20, 16, 14, 12; b/i/bi select F2/F3/F4;
    // <hr> draws a stroked line; <ul><li> indents by 20pt.
    let html = concat!(
        "<h1>H1</h1><h2>H2</h2><h3>H3</h3><h4>H4</h4><h5>H5</h5><h6>H6</h6>",
        "<p>Plain <b>Bold</b> <i>Italic</i> <strong><em>Both</em></strong></p>",
        "<br><hr><ul><li>Bulleted</li></ul>",
    );
    let styled = renderer.render_html(html, None).await.unwrap();
    let doc = Document::load_mem(&styled).unwrap();
    let page_id = *doc.get_pages().get(&1).unwrap();
    let content = doc.get_and_decode_page_content(page_id).unwrap();

    let mut tf_pairs: Vec<(String, f32)> = Vec::new();
    let mut has_stroke = false;
    let mut indented_x = false;
    for op in &content.operations {
        match op.operator.as_str() {
            "Tf" => {
                let name = String::from_utf8_lossy(op.operands[0].as_name().unwrap()).into_owned();
                let size = op.operands[1].as_float().unwrap();
                tf_pairs.push((name, size));
            }
            "S" => has_stroke = true,
            "Td" if (op.operands[0].as_float().unwrap() - 92.0).abs() < 0.01 => {
                indented_x = true;
            }
            _ => {}
        }
    }
    for expected in [28.0, 24.0, 20.0, 16.0, 14.0, 12.0] {
        assert!(
            tf_pairs
                .iter()
                .any(|(f, sz)| f == "F2" && (*sz - expected).abs() < 0.01),
            "missing heading size {expected} in {tf_pairs:?}"
        );
    }
    assert!(tf_pairs.iter().any(|(f, _)| f == "F1"));
    assert!(tf_pairs.iter().any(|(f, _)| f == "F2"));
    assert!(tf_pairs.iter().any(|(f, _)| f == "F3"));
    assert!(tf_pairs.iter().any(|(f, _)| f == "F4"));
    assert!(has_stroke, "expected <hr> stroke operator");
    assert!(
        indented_x,
        "expected <ul><li> indented by 20pt from 72pt margin"
    );

    // Template interpolation matches JS regex rules, array paths, null/missing, and JS stringify.
    let data = json!({
        "name": "Alice",
        "items": ["first", "second"],
        "empty": null,
        "meta": { "nested": 1 },
        "tags": ["a", "b"]
    });
    let template = concat!(
        "<p>Expr: {{ foo + bar }} Blank: {{ }}</p>",
        "<p>Nested: {{ a {{ name }} Overlap: {{{name}}}</p>",
        "<p>Idx: {{ items.1 }} Miss: [{{ missing }}] Null: [{{ empty }}]</p>",
        "<p>Obj: {{ meta }} Arr: {{ tags }}</p>",
    );
    let rendered = renderer
        .render_template(template, data.as_object().unwrap(), None)
        .await
        .unwrap();
    let text = Document::load_mem(&rendered)
        .unwrap()
        .extract_text(&[1])
        .unwrap();
    assert!(text.contains("Expr: {{ foo + bar }} Blank: {{ }}"));
    assert!(text.contains("Nested: {{ a Alice Overlap: {Alice}"));
    assert!(text.contains("Idx: second Miss: [] Null: []"));
    assert!(text.contains("Obj: [object Object] Arr: a,b"));

    // Watermark handles trimmed rgba(...) colors and default options.
    let marked = renderer
        .watermark(
            &blank,
            "DRAFT",
            Some(&Watermark {
                color: Some("  rgba(255, 0, 0, 0.5)  ".into()),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let marked_text = Document::load_mem(&marked)
        .unwrap()
        .extract_text(&[1])
        .unwrap();
    assert!(marked_text.contains("DRAFT"));
    assert!(renderer.watermark(&blank, "DEFAULT", None).await.is_ok());

    // to_images returns 501 pdf.error.toImagesNotSupported on NativePdf.
    let err = renderer.to_images(&blank, None).await.unwrap_err();
    assert_eq!(err.kind, HttpError::Rejected(501));
    assert_eq!(
        err.error_key.as_deref(),
        Some("pdf.error.toImagesNotSupported")
    );

    // Empty template is also accepted.
    let empty_tpl = renderer
        .render_template("", &Map::new(), None)
        .await
        .unwrap();
    assert_eq!(renderer.page_count(&empty_tpl).await.unwrap(), 1);
}
