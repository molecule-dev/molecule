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

/// Build a compact, spec-valid TrueType (`.ttf`) binary with `head`, `hhea`, `maxp`,
/// `hmtx`, `post`, `OS/2`, `name`, and `cmap` (format 4) tables for deterministic tests.
fn build_synthetic_ttf(postscript_name: &str, units_per_em: u16, advance_units: u16) -> Vec<u8> {
    let mut head = vec![0u8; 54];
    head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    head[12..16].copy_from_slice(&0x5F0F_3CF5u32.to_be_bytes()); // magicNumber
    head[18..20].copy_from_slice(&units_per_em.to_be_bytes());
    head[36..38].copy_from_slice(&(-50i16).to_be_bytes()); // xMin
    head[38..40].copy_from_slice(&(-200i16).to_be_bytes()); // yMin
    head[40..42].copy_from_slice(&1000i16.to_be_bytes()); // xMax
    head[42..44].copy_from_slice(&800i16.to_be_bytes()); // yMax

    let mut hhea = vec![0u8; 36];
    hhea[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    hhea[4..6].copy_from_slice(&800i16.to_be_bytes()); // ascent
    hhea[6..8].copy_from_slice(&(-200i16).to_be_bytes()); // descent
    hhea[34..36].copy_from_slice(&2u16.to_be_bytes()); // numberOfHMetrics = 2

    let mut maxp = vec![0u8; 6];
    maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    maxp[4..6].copy_from_slice(&128u16.to_be_bytes()); // numGlyphs

    let mut hmtx = Vec::new();
    // glyph 0 (.notdef) + glyph 1 (all mapped glyphs use metric index 1)
    hmtx.extend_from_slice(&500u16.to_be_bytes());
    hmtx.extend_from_slice(&0i16.to_be_bytes());
    hmtx.extend_from_slice(&advance_units.to_be_bytes());
    hmtx.extend_from_slice(&0i16.to_be_bytes());

    let mut post = vec![0u8; 32];
    post[0..4].copy_from_slice(&0x0003_0000u32.to_be_bytes());
    post[12..16].copy_from_slice(&1u32.to_be_bytes()); // isFixedPitch = 1

    let mut os2 = vec![0u8; 96];
    os2[0..2].copy_from_slice(&2u16.to_be_bytes()); // version 2
    os2[4..6].copy_from_slice(&400u16.to_be_bytes()); // usWeightClass
    os2[88..90].copy_from_slice(&700i16.to_be_bytes()); // sCapHeight

    // `name` table with Windows UTF-16BE PostScript name (platform 3, encoding 1, nameID 6).
    let utf16_name: Vec<u8> = postscript_name
        .encode_utf16()
        .flat_map(u16::to_be_bytes)
        .collect();
    let mut name = Vec::new();
    name.extend_from_slice(&0u16.to_be_bytes()); // format
    name.extend_from_slice(&1u16.to_be_bytes()); // count
    name.extend_from_slice(&18u16.to_be_bytes()); // stringOffset = 6 + 12
    name.extend_from_slice(&3u16.to_be_bytes()); // platformID = Windows
    name.extend_from_slice(&1u16.to_be_bytes()); // encodingID = Unicode BMP
    name.extend_from_slice(&0x0409u16.to_be_bytes()); // languageID = en-US
    name.extend_from_slice(&6u16.to_be_bytes()); // nameID = PostScript name
    name.extend_from_slice(&(utf16_name.len() as u16).to_be_bytes());
    name.extend_from_slice(&0u16.to_be_bytes()); // offset
    name.extend_from_slice(&utf16_name);

    // `cmap` table with format 4 subtable mapping ASCII 32..=126 to glyph IDs 1..=95.
    let mut cmap = Vec::new();
    cmap.extend_from_slice(&0u16.to_be_bytes()); // version
    cmap.extend_from_slice(&1u16.to_be_bytes()); // numTables
    cmap.extend_from_slice(&3u16.to_be_bytes()); // platformID = 3
    cmap.extend_from_slice(&1u16.to_be_bytes()); // encodingID = 1
    cmap.extend_from_slice(&12u32.to_be_bytes()); // offset = 12
    // Format 4 subtable: 2 segments ([32..=126], [0xFFFF..=0xFFFF])
    let mut sub = Vec::new();
    sub.extend_from_slice(&4u16.to_be_bytes()); // format
    sub.extend_from_slice(&32u16.to_be_bytes()); // length
    sub.extend_from_slice(&0u16.to_be_bytes()); // language
    sub.extend_from_slice(&4u16.to_be_bytes()); // segCountX2 = 2 * 2
    sub.extend_from_slice(&4u16.to_be_bytes()); // searchRange
    sub.extend_from_slice(&1u16.to_be_bytes()); // entrySelector
    sub.extend_from_slice(&0u16.to_be_bytes()); // rangeShift
    sub.extend_from_slice(&126u16.to_be_bytes()); // endCode[0]
    sub.extend_from_slice(&0xFFFFu16.to_be_bytes()); // endCode[1]
    sub.extend_from_slice(&0u16.to_be_bytes()); // reservedPad
    sub.extend_from_slice(&32u16.to_be_bytes()); // startCode[0]
    sub.extend_from_slice(&0xFFFFu16.to_be_bytes()); // startCode[1]
    // idDelta[0]: 32 + (-31) = 1 (wrapping u16)
    sub.extend_from_slice(&((-31i16) as u16).to_be_bytes());
    sub.extend_from_slice(&1u16.to_be_bytes()); // idDelta[1]
    sub.extend_from_slice(&0u16.to_be_bytes()); // idRangeOffset[0]
    sub.extend_from_slice(&0u16.to_be_bytes()); // idRangeOffset[1]
    cmap.extend_from_slice(&sub);

    let tables: [(&[u8; 4], Vec<u8>); 8] = [
        (b"OS/2", os2),
        (b"cmap", cmap),
        (b"head", head),
        (b"hhea", hhea),
        (b"hmtx", hmtx),
        (b"maxp", maxp),
        (b"name", name),
        (b"post", post),
    ];

    let num_tables = tables.len() as u16;
    let mut out = Vec::new();
    out.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    out.extend_from_slice(&num_tables.to_be_bytes());
    out.extend_from_slice(&128u16.to_be_bytes()); // searchRange
    out.extend_from_slice(&3u16.to_be_bytes()); // entrySelector
    out.extend_from_slice(&0u16.to_be_bytes()); // rangeShift

    let mut data_offset = 12usize + tables.len() * 16;
    for (tag, body) in &tables {
        out.extend_from_slice(*tag);
        out.extend_from_slice(&0u32.to_be_bytes()); // checkSum
        out.extend_from_slice(&(data_offset as u32).to_be_bytes());
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        let padded = (body.len() + 3) & !3;
        data_offset += padded;
    }
    for (_, body) in &tables {
        out.extend_from_slice(body);
        while out.len() % 4 != 0 {
            out.push(0);
        }
    }
    out
}

#[tokio::test]
async fn native_programmatic_pdf_embeds_custom_truetype_font_and_rejects_invalid_fonts() {
    let dir = tempfile::tempdir().unwrap();
    let ttf_path = dir.path().join("molecule-sans.ttf");
    let ttf_bytes = build_synthetic_ttf("MoleculeSans-Regular", 1000, 625);
    std::fs::write(&ttf_path, &ttf_bytes).unwrap();

    // Font::from_name_or_path matches TS PDFKit defaultFont string resolution.
    assert_eq!(Font::from_name_or_path("Helvetica"), Font::Helvetica);
    assert_eq!(Font::from_name_or_path("Times-Roman"), Font::Times);
    assert_eq!(Font::from_name_or_path("Courier"), Font::Courier);
    assert_eq!(
        Font::from_name_or_path(ttf_path.to_str().unwrap()),
        Font::CustomPath(ttf_path.clone())
    );

    let renderer = create_provider(Config {
        font: Font::custom_path(&ttf_path),
        font_size: 14.0,
        ..Config::default()
    })
    .unwrap();
    assert_eq!(renderer.custom_font_name(), Some("MoleculeSans-Regular"));

    let rendered = renderer
        .render_html(
            "<h1>Custom Font Heading</h1><p>Body <b>Bold</b> <i>Italic</i></p>",
            None,
        )
        .await
        .unwrap();
    assert!(rendered.starts_with(b"%PDF-"));

    let doc = Document::load_mem(&rendered).unwrap();
    let text = doc.extract_text(&[1]).unwrap();
    assert!(text.contains("Custom Font Heading"));
    assert!(text.contains("Body"));
    assert!(text.contains("Bold"));
    assert!(text.contains("Italic"));

    // Verify embedded TrueType dictionary, FontDescriptor, Widths, and FontFile2 bytes.
    let page_id = *doc.get_pages().get(&1).unwrap();
    let page_dict = doc.get_dictionary(page_id).unwrap();
    let parent_id = page_dict.get(b"Parent").unwrap().as_reference().unwrap();
    let parent_dict = doc.get_dictionary(parent_id).unwrap();
    let resources_id = parent_dict
        .get(b"Resources")
        .unwrap()
        .as_reference()
        .unwrap();
    let resources = doc.get_dictionary(resources_id).unwrap();
    let fonts = resources.get(b"Font").unwrap().as_dict().unwrap();
    let f1_id = fonts.get(b"F1").unwrap().as_reference().unwrap();
    let f2_id = fonts.get(b"F2").unwrap().as_reference().unwrap();
    // Custom single font is shared across style slots, matching TS pdfkit getFontVariant.
    assert_eq!(f1_id, f2_id);

    let font_dict = doc.get_dictionary(f1_id).unwrap();
    assert_eq!(
        font_dict.get(b"Subtype").unwrap().as_name().unwrap(),
        b"TrueType"
    );
    assert_eq!(
        font_dict.get(b"BaseFont").unwrap().as_name().unwrap(),
        b"MoleculeSans-Regular"
    );
    assert_eq!(
        font_dict.get(b"Encoding").unwrap().as_name().unwrap(),
        b"WinAnsiEncoding"
    );
    assert_eq!(font_dict.get(b"FirstChar").unwrap().as_i64().unwrap(), 32);
    assert_eq!(font_dict.get(b"LastChar").unwrap().as_i64().unwrap(), 255);
    let widths = font_dict.get(b"Widths").unwrap().as_array().unwrap();
    assert_eq!(widths.len(), 224);
    // ASCII 'A' (65 -> index 33) uses advance_units = 625 from our synthetic hmtx + cmap.
    assert_eq!(widths[65 - 32].as_i64().unwrap(), 625);

    let desc_id = font_dict
        .get(b"FontDescriptor")
        .unwrap()
        .as_reference()
        .unwrap();
    let desc = doc.get_dictionary(desc_id).unwrap();
    assert_eq!(
        desc.get(b"FontName").unwrap().as_name().unwrap(),
        b"MoleculeSans-Regular"
    );
    assert_eq!(desc.get(b"Ascent").unwrap().as_i64().unwrap(), 800);
    assert_eq!(desc.get(b"Descent").unwrap().as_i64().unwrap(), -200);
    assert_eq!(desc.get(b"CapHeight").unwrap().as_i64().unwrap(), 700);
    // FixedPitch (1) | Nonsymbolic (32) = 33.
    assert_eq!(desc.get(b"Flags").unwrap().as_i64().unwrap(), 33);

    let ff2_id = desc.get(b"FontFile2").unwrap().as_reference().unwrap();
    let ff2 = doc.get_object(ff2_id).unwrap().as_stream().unwrap();
    assert_eq!(
        ff2.dict.get(b"Length1").unwrap().as_i64().unwrap(),
        ttf_bytes.len() as i64
    );
    assert_eq!(ff2.content, ttf_bytes);

    // Invalid font inputs fail fast with 400 invalidInput.
    let bad_file = dir.path().join("not-a-font.ttf");
    std::fs::write(&bad_file, b"not a truetype file").unwrap();
    let zero_em_file = dir.path().join("zero-em.ttf");
    std::fs::write(&zero_em_file, build_synthetic_ttf("ZeroEm", 0, 500)).unwrap();
    for bad_path in [
        dir.path().join("missing.ttf"),
        dir.path().to_path_buf(),
        bad_file,
        zero_em_file,
    ] {
        let err = NativePdf::new(Config {
            font: Font::CustomPath(bad_path),
            ..Config::default()
        })
        .err()
        .unwrap();
        assert_eq!(err.kind, HttpError::Rejected(400));
    }
}
