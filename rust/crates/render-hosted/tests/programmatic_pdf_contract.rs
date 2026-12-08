use lopdf::{Document, dictionary, text_string};
use molecule_api::pdf::{Margin, Options, PageFormat, PdfProvider, Watermark};
use molecule_api_render_hosted::programmatic_pdf::{Config, Font, NativePdf};
use serde_json::json;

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
