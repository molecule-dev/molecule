use std::{collections::BTreeMap, num::NonZeroUsize, sync::Arc};

use lopdf::{
    Document as Pdf, EncryptionState, EncryptionVersion, Object, Permissions, Stream,
    content::{Content, Operation},
    dictionary,
    encryption::crypt_filters::{Aes128CryptFilter, CryptFilter},
    text_string,
};
use molecule_api::document_text::{
    Document, DocumentTextError, DocumentTextProvider, Options, PageLimit,
};
use molecule_api_document_text_pdfjs::PdfText;

#[tokio::test]
async fn native_pdf_extracts_ordered_text_metadata_and_page_limits() {
    let bytes = serialize(sample());
    let provider = PdfText::default();
    let input = || Document {
        data: &bytes,
        password: None,
    };
    let result = provider.extract(input(), Options::default()).await.unwrap();
    assert_eq!(result.page_count, 2);
    assert_eq!(result.pages_omitted, 0);
    assert!(!result.truncated);
    assert_eq!(result.text, "Rust first page.\n\nRust second page.");
    assert_eq!(result.pages[1].page_number, 2);
    let info = result.info.unwrap();
    assert_eq!(info.title.as_deref(), Some("Rust PDF résumé"));
    assert_eq!(info.author.as_deref(), Some("Molecule fixture"));
    assert!(info.creator.is_none());
    let result = provider
        .extract(
            input(),
            Options {
                max_pages: Some(PageLimit::new(1).unwrap()),
                include_pages: Some(false),
            },
        )
        .await
        .unwrap();
    assert_eq!(result.text, "Rust first page.");
    assert_eq!(result.page_count, 2);
    assert_eq!(result.pages_omitted, 2);
    assert!(result.pages.is_empty());
    let provider = PdfText::new(
        PageLimit::new(1).unwrap(),
        NonZeroUsize::new(10).unwrap(),
        NonZeroUsize::MIN,
    )
    .unwrap();
    let result = provider.extract(input(), Options::default()).await.unwrap();
    assert_eq!(result.text, "Rust first");
    assert!(result.truncated);
    assert_eq!(result.pages[0].text, "Rust first page.");
    assert_eq!(result.pages_omitted, 1);
}

#[tokio::test]
async fn native_pdf_decrypts_a_real_aes_fixture_and_refuses_invalid_documents() {
    let mut document = sample();
    let filter: Arc<dyn CryptFilter> = Arc::new(Aes128CryptFilter);
    let settings = EncryptionVersion::V4 {
        document: &document,
        encrypt_metadata: true,
        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
        stream_filter: b"StdCF".to_vec(),
        string_filter: b"StdCF".to_vec(),
        owner_password: "rust-fixture-owner",
        user_password: "rust-fixture-reader",
        permissions: Permissions::all(),
    };
    let state = EncryptionState::try_from(settings).unwrap();
    document.encrypt(&state).unwrap();
    let bytes = serialize(document);
    let provider = PdfText::default();
    for password in [None, Some("rust-fixture-wrong")] {
        let result = provider
            .extract(
                Document {
                    data: &bytes,
                    password,
                },
                Options::default(),
            )
            .await;
        assert!(matches!(result, Err(DocumentTextError::Encrypted)));
    }
    let result = provider
        .extract(
            Document {
                data: &bytes,
                password: Some("rust-fixture-reader"),
            },
            Options::default(),
        )
        .await
        .unwrap();
    assert_eq!(result.text, "Rust first page.\n\nRust second page.");
    assert_eq!(
        result.info.unwrap().title.as_deref(),
        Some("Rust PDF résumé")
    );
    let invalid = provider
        .extract(
            Document {
                data: b"Rust plain text",
                password: None,
            },
            Options::default(),
        )
        .await;
    assert!(matches!(invalid, Err(DocumentTextError::Parse)));
}

fn sample() -> Pdf {
    let mut document = Pdf::with_version("1.6");
    let root_pages = document.new_object_id();
    let font = document.add_object(dictionary! { "Type"=>"Font", "Subtype"=>"Type1", "BaseFont"=>"Helvetica", "Encoding"=>"WinAnsiEncoding" });
    let resources = document.add_object(dictionary! { "Font"=>dictionary! { "F1"=>font } });
    let children = ["Rust first page.", "Rust second page."].map(|text| {
        let contents = Content {
            operations: vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 12.into()]),
                Operation::new("Td", vec![20.into(), 200.into()]),
                Operation::new("Tj", vec![Object::string_literal(text)]),
                Operation::new("ET", vec![]),
            ],
        }
        .encode()
        .unwrap();
        let stream = document.add_object(Stream::new(dictionary! {}, contents));
        Object::Reference(
            document
                .add_object(dictionary! { "Type"=>"Page","Parent"=>root_pages,"Contents"=>stream }),
        )
    });
    document.objects.insert(root_pages, dictionary! {"Type"=>"Pages","Kids"=>children.to_vec(),"Count"=>2,"Resources"=>resources,"MediaBox"=>vec![0.into(),0.into(),300.into(),300.into()]}.into());
    let root = document.add_object(dictionary! {"Type"=>"Catalog","Pages"=>root_pages});
    let info = document.add_object(dictionary! {"Title"=>text_string(" Rust PDF résumé "),"Author"=>text_string("Molecule fixture"),"Creator"=>text_string("")});
    document.trailer.set("Root", root);
    document.trailer.set("Info", info);
    document.trailer.set(
        "ID",
        vec![
            Object::string_literal("rust-fixture-pdf-id"),
            Object::string_literal("rust-fixture-pdf-id"),
        ],
    );
    document
}

fn serialize(mut document: Pdf) -> Vec<u8> {
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).unwrap();
    bytes
}
