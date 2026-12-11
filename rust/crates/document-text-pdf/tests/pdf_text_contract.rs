use std::{collections::BTreeMap, fs, num::NonZeroUsize, process::Command, sync::Arc};

use lopdf::{
    Document as Pdf, EncryptionState, EncryptionVersion, Object, Permissions, Stream,
    content::{Content, Operation},
    dictionary,
    encryption::crypt_filters::{Aes128CryptFilter, CryptFilter},
    text_string,
};
use molecule_api::document_text::{
    Document, DocumentTextError, DocumentTextProvider, MAX_PAGES, MAX_PASSWORD_CHARS,
    MAX_TEXT_CHARS, Options, PageLimit,
};
use molecule_api_document_text_pdfjs::PdfText;
use serde_json::{Value, json};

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
    let bytes = encrypted_sample();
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

#[tokio::test]
#[ignore = "requires the pinned published PDF.js document text provider"]
async fn native_pdf_text_matches_published_extraction_and_password_handling() {
    let fixture = tempfile::Builder::new()
        .prefix("rust-pdf-text-")
        .tempdir()
        .unwrap();
    let plain = serialize(sample());
    let encrypted = encrypted_sample();
    let mut metadata_sample = sample();
    let info = metadata_sample.add_object(dictionary! {
        "Title"=>text_string(&format!("\u{feff}{}x", "🚀".repeat(1000))),
        "Subject"=>text_string("\u{feff} Rust UTF-16 metadata \u{feff}"),
    });
    metadata_sample.trailer.set("Info", info);
    let bounded = serialize(metadata_sample);
    let paths = [
        fixture.path().join("plain.pdf"),
        fixture.path().join("encrypted.pdf"),
        fixture.path().join("bounded.pdf"),
    ];
    for (path, bytes) in paths.iter().zip([&plain, &encrypted, &bounded]) {
        fs::write(path, bytes).unwrap();
    }
    let module = std::env::var_os("MOLECULE_TEST_DOCUMENT_TEXT_PDFJS_JS_MODULE").unwrap();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/pdfjs-reference.mjs"
            ))
            .arg(module)
            .args(paths)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        reference["limits"],
        json!({
            "maxTextChars":MAX_TEXT_CHARS,"maxPages":MAX_PAGES,"maxPasswordChars":MAX_PASSWORD_CHARS,
        })
    );
    let provider = PdfText::default();
    let within = PdfText::new(
        PageLimit::new(1).unwrap(),
        NonZeroUsize::new(10).unwrap(),
        NonZeroUsize::MIN,
    )
    .unwrap();
    let input = || Document {
        data: &plain,
        password: None,
    };
    let results = [
        provider.extract(input(), Options::default()).await.unwrap(),
        provider
            .extract(
                input(),
                Options {
                    max_pages: Some(PageLimit::new(1).unwrap()),
                    include_pages: Some(false),
                },
            )
            .await
            .unwrap(),
        within.extract(input(), Options::default()).await.unwrap(),
        provider
            .extract(
                Document {
                    data: &encrypted,
                    password: Some("rust-fixture-reader"),
                },
                Options::default(),
            )
            .await
            .unwrap(),
        provider
            .extract(
                Document {
                    data: &bounded,
                    password: None,
                },
                Options::default(),
            )
            .await
            .unwrap(),
    ];
    assert_eq!(json!(results), reference["results"]);
    let invalid_password = "🚀".repeat(MAX_PASSWORD_CHARS / 2 + 1);
    let failures = [
        provider
            .extract(
                Document {
                    data: &encrypted,
                    password: None,
                },
                Options::default(),
            )
            .await
            .unwrap_err(),
        provider
            .extract(
                Document {
                    data: &encrypted,
                    password: Some("rust-fixture-wrong"),
                },
                Options::default(),
            )
            .await
            .unwrap_err(),
        provider
            .extract(
                Document {
                    data: b"Rust plain text",
                    password: None,
                },
                Options::default(),
            )
            .await
            .unwrap_err(),
        provider
            .extract(
                Document {
                    data: &plain,
                    password: Some(""),
                },
                Options::default(),
            )
            .await
            .unwrap_err(),
        provider
            .extract(
                Document {
                    data: &plain,
                    password: Some(&invalid_password),
                },
                Options::default(),
            )
            .await
            .unwrap_err(),
    ];
    let failures = failures.map(|error| match error {
        DocumentTextError::Encrypted => "encrypted",
        DocumentTextError::Parse => "parse",
        DocumentTextError::InvalidInput => "invalid",
        other => panic!("unexpected extraction error: {other}"),
    });
    assert_eq!(json!(failures), reference["failures"]);
}

fn encrypted_sample() -> Vec<u8> {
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
    serialize(document)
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

#[tokio::test]
async fn native_pdf_validates_limits_config_owner_only_encryption_and_metadata_bounds() {
    use molecule_api::{
        bond::Registry,
        document_text::{DOCUMENT_TEXT, extract as extract_bonded},
    };
    use molecule_api_document_text_pdfjs::{DOCUMENT_TEXT_LIMITS, PdfTextConfig, create_provider};

    assert_eq!(DOCUMENT_TEXT_LIMITS.max_text_chars, 500_000);
    assert_eq!(DOCUMENT_TEXT_LIMITS.max_pages, 500);
    assert_eq!(DOCUMENT_TEXT_LIMITS.max_password_chars, 256);

    let provider = create_provider(PdfTextConfig::default()).unwrap();
    assert_eq!(provider.name(), "pdfjs");

    // Rejects invalid configs
    assert!(matches!(
        create_provider(PdfTextConfig {
            max_pages: Some(0),
            ..PdfTextConfig::default()
        }),
        Err(DocumentTextError::InvalidInput)
    ));
    assert!(matches!(
        create_provider(PdfTextConfig {
            max_pages: Some(501),
            ..PdfTextConfig::default()
        }),
        Err(DocumentTextError::InvalidInput)
    ));
    assert!(matches!(
        create_provider(PdfTextConfig {
            max_text_chars: Some(MAX_TEXT_CHARS + 1),
            ..PdfTextConfig::default()
        }),
        Err(DocumentTextError::InvalidInput)
    ));

    let plain = serialize(sample());
    // Refuses empty bytes, empty password, and overlong UTF-16 password
    assert!(matches!(
        provider
            .extract(
                Document {
                    data: &[],
                    password: None,
                },
                Options::default()
            )
            .await,
        Err(DocumentTextError::InvalidInput)
    ));
    assert!(matches!(
        provider
            .extract(
                Document {
                    data: &plain,
                    password: Some(""),
                },
                Options::default()
            )
            .await,
        Err(DocumentTextError::InvalidInput)
    ));
    let long_pw = "🚀".repeat(MAX_PASSWORD_CHARS / 2 + 1);
    assert!(matches!(
        provider
            .extract(
                Document {
                    data: &plain,
                    password: Some(&long_pw),
                },
                Options::default()
            )
            .await,
        Err(DocumentTextError::InvalidInput)
    ));

    // Owner-password-only encrypted PDF opens without caller password (empty user password)
    let mut owner_only = sample();
    let filter: Arc<dyn CryptFilter> = Arc::new(Aes128CryptFilter);
    let settings = EncryptionVersion::V4 {
        document: &owner_only,
        encrypt_metadata: true,
        crypt_filters: BTreeMap::from([(b"StdCF".to_vec(), filter)]),
        stream_filter: b"StdCF".to_vec(),
        string_filter: b"StdCF".to_vec(),
        owner_password: "rust-owner-secret",
        user_password: "",
        permissions: Permissions::all(),
    };
    owner_only
        .encrypt(&EncryptionState::try_from(settings).unwrap())
        .unwrap();
    let owner_bytes = serialize(owner_only);
    let opened = provider
        .extract(
            Document {
                data: &owner_bytes,
                password: None,
            },
            Options::default(),
        )
        .await
        .unwrap();
    assert_eq!(opened.text, "Rust first page.\n\nRust second page.");

    // Metadata bounds: trims BOM/whitespace, caps at 2000 UTF-16 units without splitting surrogates, reads all 5 fields
    let mut meta_doc = sample();
    let info = meta_doc.add_object(dictionary! {
        "Title" => text_string(&format!("\u{feff}{}x", "🚀".repeat(1000))),
        "Author" => text_string("  Author  "),
        "Subject" => text_string("\u{feff}Subject\u{feff}"),
        "Creator" => text_string("CreatorTool"),
        "Producer" => text_string("ProducerLib"),
    });
    meta_doc.trailer.set("Info", info);
    let meta_bytes = serialize(meta_doc);
    let meta_result = provider
        .extract(
            Document {
                data: &meta_bytes,
                password: None,
            },
            Options::default(),
        )
        .await
        .unwrap();
    let info = meta_result.info.unwrap();
    assert_eq!(info.title.as_deref(), Some("🚀".repeat(1000).as_str()));
    assert_eq!(info.author.as_deref(), Some("Author"));
    assert_eq!(info.subject.as_deref(), Some("Subject"));
    assert_eq!(info.creator.as_deref(), Some("CreatorTool"));
    assert_eq!(info.producer.as_deref(), Some("ProducerLib"));

    // Works through the Registry bond accessor
    let registry = Registry::default();
    registry
        .register(DOCUMENT_TEXT, Arc::new(provider))
        .unwrap();
    let bonded = extract_bonded(
        &registry,
        Document {
            data: &plain,
            password: None,
        },
        Options::default(),
    )
    .await
    .unwrap();
    assert_eq!(bonded.page_count, 2);
}
