use std::{
    fs,
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::{
    ai_translation::{Formality, LanguageType, TRANSLATION, Text, TranslateParams, Translator},
    analytics::{ANALYTICS, Analytics, AnalyticsError, BondFailures, Event, PageView, User},
    bond::Registry,
    http::HttpError,
    ocr::{Input, OCR, OcrProvider, Options},
    secrets::SecretValue,
};
use molecule_api_aws_services::{AmazonTranslate, AwsCredentials, Config, Textract};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

const LIST: &str = "AWSShineFrontendService_20170701.ListLanguages";
const TRANSLATE: &str = "AWSShineFrontendService_20170701.TranslateText";
const OCR_IMAGE: &[u8] = include_bytes!("fixtures/rust-ocr.png");

struct Fixture {
    calls: mpsc::UnboundedSender<(HeaderMap, Value)>,
    list_attempts: AtomicU8,
}

struct FailureReceiver(mpsc::UnboundedSender<Event>);

#[async_trait::async_trait]
impl Analytics for FailureReceiver {
    async fn identify(&self, _: User) -> Result<(), AnalyticsError> {
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.0.send(event).unwrap();
        Ok(())
    }

    async fn page(&self, _: PageView) -> Result<(), AnalyticsError> {
        Ok(())
    }
}

async fn vendor(State(fixture): State<Arc<Fixture>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let target = headers["x-amz-target"].to_str().unwrap();
    let reply = match target {
        LIST if fixture.list_attempts.fetch_add(1, Ordering::Relaxed) == 0 => (
            StatusCode::SERVICE_UNAVAILABLE, "rust-credential-echo"
        ).into_response(),
        LIST => Json(json!({"Languages":[{"LanguageCode":"de","LanguageName":"German"},{"LanguageCode":"en"}]})).into_response(),
        TRANSLATE if body["Text"] == "rust-reject" => (
            StatusCode::FORBIDDEN, Json(json!({"message":"rust-credential-echo"}))
        ).into_response(),
        TRANSLATE => Json(json!({
            "TranslatedText":format!("Übersetzt {}", body["Text"].as_str().unwrap().replace("{{2}}", "{{ 2 }}")),
            "SourceLanguageCode":"en"
        })).into_response(),
        "Textract.DetectDocumentText" if body["Document"]["Bytes"] == STANDARD.encode(b"rust-empty") => {
            Json(json!({})).into_response()
        }
        "Textract.DetectDocumentText" if body["Document"]["Bytes"] == STANDARD.encode(b"rust-error") => {
            (StatusCode::FORBIDDEN, Json(json!({"message":"rust-wire-private-details"}))).into_response()
        }
        "Textract.DetectDocumentText" => Json(json!({
            "Blocks":[
                {"BlockType":"PAGE"},{"BlockType":"LINE","Text":"Rust first line","Confidence":75},
                {"Text":"No type","Confidence":100},
                {"BlockType":"WORD","Text":"Rust","Confidence":100},
                {"BlockType":"LINE","Text":"Rust second line","Confidence":95},
                {"BlockType":"LINE","Text":"Rust unscored line"}
            ]
        })).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    };
    fixture.calls.send((headers, body)).unwrap();
    reply
}

type Calls = mpsc::UnboundedReceiver<(HeaderMap, Value)>;

async fn fixture() -> (String, Calls, tokio::task::JoinHandle<()>) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/rust-aws", post(vendor))
        .route("/rust-aws/", post(vendor))
        .with_state(Arc::new(Fixture {
            calls: observed,
            list_attempts: AtomicU8::default(),
        }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/rust-aws", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (url, calls, server)
}

fn credentials() -> AwsCredentials {
    AwsCredentials {
        access_key_id: SecretValue::new("rust-aws-key-fixture"),
        secret_access_key: SecretValue::new("rust-signing-secret"),
        session_token: Some(SecretValue::new("rust-session-fixture")),
    }
}

fn config(endpoint: String) -> Config {
    Config {
        region: "us-east-1".to_owned(),
        endpoint: Some(endpoint),
        timeout: Duration::from_secs(3),
    }
}

fn signed(headers: &HeaderMap, service: &str, target: &str) {
    assert_eq!(headers["x-amz-target"], target);
    let auth = headers[header::AUTHORIZATION].to_str().unwrap();
    assert!(auth.starts_with("AWS4-HMAC-SHA256 Credential=rust-aws-key-fixture/"));
    assert!(auth.contains(&format!("/us-east-1/{service}/aws4_request")));
    assert!(
        auth.contains(
            "SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target"
        )
    );
    assert_eq!(headers["x-amz-security-token"], "rust-session-fixture");
    assert_eq!(headers[header::CONTENT_TYPE], "application/x-amz-json-1.1");
    assert!(headers.contains_key("x-amz-date"));
    assert!(!auth.contains("rust-signing-secret"));
}

async fn published_provider(
    module_variable: &str,
    script: &str,
    arguments: impl IntoIterator<Item = String>,
) -> Value {
    let module = std::env::var_os(module_variable).expect("the pinned published provider");
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join(script);
    let arguments: Vec<_> = arguments.into_iter().collect();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(script)
            .arg(module)
            .args(arguments)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("NO_PROXY", "127.0.0.1,localhost")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published provider fixture failed: {}",
        String::from_utf8_lossy(&output.stderr),
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[tokio::test]
async fn amazon_translate_preserves_order_placeholders_settings_and_usage() {
    let (url, mut calls, server) = fixture().await;
    let registry = Registry::default();
    registry.bond_named(
        TRANSLATION,
        "amazon",
        Arc::new(AmazonTranslate::new(credentials(), config(url)).unwrap()),
    );
    let provider = registry.require_named(TRANSLATION, "amazon").unwrap();
    let languages = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap();
    assert_eq!(languages[0].name, "German");
    assert_eq!(languages[1].name, "en");
    for _ in 0..2 {
        let (headers, body) = calls.try_recv().unwrap();
        signed(&headers, "translate", LIST);
        assert_eq!(body, json!({"DisplayLanguageCode":"en"}));
    }
    let inputs = vec![
        "Use rust-token twice rust-token; {{1}}.".to_owned(),
        "Hello 🌐".to_owned(),
    ];
    let count = inputs
        .iter()
        .map(|text| text.encode_utf16().count() as u64)
        .sum::<u64>();
    let mut params = TranslateParams::new(Text::Many(inputs.clone()), "de");
    params.formality = Some(Formality::PreferMore);
    params.glossary_id = Some("rust-glossary".to_owned());
    params.protect = vec!["rust".to_owned(), "rust-token".to_owned()];
    let translated = provider.translate(&params).await.unwrap().translations;
    for (result, input) in translated.iter().zip(inputs) {
        assert_eq!(result.text, format!("Übersetzt {input}"));
        assert_eq!(result.detected_source_lang, "en");
    }
    let (headers, body) = calls.try_recv().unwrap();
    signed(&headers, "translate", TRANSLATE);
    assert_eq!(
        body,
        json!({
            "Text":"Use {{2}} twice {{3}}; {{1}}.","TargetLanguageCode":"de","SourceLanguageCode":"auto",
            "Settings":{"Formality":"FORMAL"},"TerminologyNames":["rust-glossary"]
        })
    );
    assert_eq!(calls.try_recv().unwrap().1["Text"], "Hello 🌐");
    let usage = provider.usage().await.unwrap();
    assert_eq!(
        serde_json::to_value(usage).unwrap(),
        json!({"characterCount":count,"characterLimit":null})
    );
    for invalid in [String::new(), "ä".repeat(5_001)] {
        assert_eq!(
            provider
                .translate(&TranslateParams::new(Text::One(invalid), "de"))
                .await
                .unwrap_err(),
            HttpError::InvalidRequest
        );
    }
    assert!(calls.try_recv().is_err());
    let rejected = provider
        .translate(&TranslateParams::new(
            Text::One("rust-reject".to_owned()),
            "de",
        ))
        .await
        .unwrap_err();
    assert_eq!(rejected, HttpError::Rejected(403));
    assert!(!format!("{rejected:?}").contains("rust-credential-echo"));
    assert_eq!(provider.usage().await.unwrap().character_count, count);
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Amazon Translate provider"]
async fn amazon_translate_matches_published_payloads_usage_and_errors() {
    let (endpoint, mut calls, server) = fixture().await;
    let analytics = Arc::new(Registry::default());
    let (reported, mut failures) = mpsc::unbounded_channel();
    analytics.bond(ANALYTICS, Arc::new(FailureReceiver(reported)));
    let rust = AmazonTranslate::new(credentials(), config(endpoint.clone()))
        .unwrap()
        .with_failure_tracking(Arc::new(BondFailures::attached(&analytics)));
    rust.supported_languages(None).await.unwrap();
    for _ in 0..2 {
        assert_eq!(calls.try_recv().unwrap().0["x-amz-target"], LIST);
    }
    let reference = published_provider(
        "MOLECULE_TEST_AMAZON_TRANSLATE_JS_MODULE",
        "amazon-translate-reference.mjs",
        [endpoint],
    )
    .await;
    let languages = rust
        .supported_languages(Some(LanguageType::Source))
        .await
        .unwrap();
    let mut params = TranslateParams::new(
        Text::Many(vec![
            "Use rust-token twice rust-token; {{1}}.".to_owned(),
            "Hello 🌐".to_owned(),
        ]),
        "de",
    );
    params.formality = Some(Formality::PreferMore);
    params.glossary_id = Some("rust-glossary".to_owned());
    params.protect = vec!["rust".to_owned(), "rust-token".to_owned()];
    let translation = rust.translate(&params).await.unwrap();
    let mut informal = TranslateParams::new(Text::One("rust-informal".to_owned()), "de");
    informal.formality = Some(Formality::Less);
    informal.source_lang = Some("en".to_owned());
    informal.glossary_id = Some(String::new());
    let informal = rust.translate(&informal).await.unwrap();
    let failure = rust
        .translate(&TranslateParams::new(
            Text::One("rust-reject".to_owned()),
            "de",
        ))
        .await
        .unwrap_err();
    assert_eq!(failure, HttpError::Rejected(403));
    let invalid = rust
        .translate(&TranslateParams::new(Text::One("ä".repeat(5_001)), "de"))
        .await
        .unwrap_err();
    assert_eq!(invalid, HttpError::InvalidRequest);
    let usage = rust.usage().await.unwrap();
    let recorded = tokio::time::timeout(Duration::from_secs(2), failures.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recorded.name, "bond.failure");
    assert_eq!(
        json!(recorded.properties),
        json!({"bond":"ai-translation-amazon","operation":"translate","errorName":"AwsTranslateHttp403"}),
    );
    assert_eq!(
        reference,
        json!({
            "languages":languages, "translation":translation, "informal":informal,
            "usage":usage, "rejected":true, "invalid":true,
        })
    );
    let observed: Vec<_> = std::iter::from_fn(|| calls.try_recv().ok()).collect();
    assert_eq!(observed.len(), 10);
    for (published, native) in observed[..5].iter().zip(&observed[5..]) {
        assert_eq!(published.1, native.1);
        assert_eq!(published.0["x-amz-target"], native.0["x-amz-target"]);
    }
    server.abort();
}

#[tokio::test]
async fn textract_uses_document_bytes_and_only_line_confidence() {
    let (url, mut calls, server) = fixture().await;
    let registry = Registry::default();
    registry.bond(
        OCR,
        Arc::new(Textract::new(credentials(), config(url)).unwrap()),
    );
    let provider = registry.require(OCR).unwrap();
    let oversized = vec![0_u8; 5 * 1024 * 1024 + 1];
    for input in [
        Input {
            data: OCR_IMAGE,
            mime_type: "image/tiff",
        },
        Input {
            data: &oversized,
            mime_type: "image/png",
        },
    ] {
        assert_eq!(
            provider
                .recognize(input, &Options::default())
                .await
                .unwrap_err(),
            HttpError::InvalidRequest
        );
    }
    assert!(calls.try_recv().is_err());
    let result = provider
        .recognize(
            Input {
                data: OCR_IMAGE,
                mime_type: "image/png",
            },
            &Options {
                language: Some("en".to_owned()),
            },
        )
        .await
        .unwrap();
    let (headers, body) = calls.try_recv().unwrap();
    signed(&headers, "textract", "Textract.DetectDocumentText");
    assert_eq!(
        body,
        json!({"Document":{"Bytes":STANDARD.encode(OCR_IMAGE)}})
    );
    let text = "Rust first line\nRust second line\nRust unscored line";
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({
            "text":text,"pages":[{"pageNumber":1,"text":text,"confidence":0.85}]
        })
    );
    server.abort();
}

#[tokio::test]
async fn textract_default_chain_loads_a_shared_profile_after_construction() {
    const CHILD: &str = "MOLECULE_RUST_TEXTRACT_DEFAULT_CHAIN_CASE";
    const PROFILE: &str = "rust-textract-shared-profile";
    const MISSING: &str = "rust-textract-missing-profile";
    if let Ok(case) = std::env::var(CHILD) {
        let textract = Textract::from_env().expect("defer credentials until a valid input");
        let invalid = textract
            .recognize(
                Input {
                    data: b"rust-invalid",
                    mime_type: "application/pdf",
                },
                &Options::default(),
            )
            .await;
        assert_eq!(invalid.unwrap_err(), HttpError::InvalidRequest);
        if case == PROFILE {
            fs::write(
                std::env::var_os("AWS_SHARED_CREDENTIALS_FILE").unwrap(),
                format!("[{PROFILE}]\naws_access_key_id = {PROFILE}\naws_secret_access_key = rust-textract-profile-fixture\n"),
            )
            .unwrap();
        }
        let result = textract
            .recognize(
                Input {
                    data: b"rust-empty",
                    mime_type: "image/jpg",
                },
                &Options::default(),
            )
            .await;
        if case == PROFILE {
            let result = result.unwrap();
            assert_eq!(result.pages[0].confidence, None);
        } else {
            assert_eq!(result.unwrap_err(), HttpError::InvalidConfiguration);
        }
        return;
    }
    let (endpoint, mut calls, server) = fixture().await;
    let config = tempfile::tempdir().unwrap();
    let credentials = tempfile::NamedTempFile::new_in(config.path()).unwrap();
    let outcomes = tokio::task::spawn_blocking(move || {
        [PROFILE, MISSING].map(|case| {
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "textract_default_chain_loads_a_shared_profile_after_construction",
                ])
                .env_clear()
                .env(CHILD, case)
                .env("AWS_TEXTRACT_ENDPOINT", &endpoint)
                .env("AWS_TEXTRACT_REGION", "us-west-2")
                .env("AWS_REGION", "us-east-1")
                .env("AWS_EC2_METADATA_DISABLED", "true")
                .env("AWS_CONFIG_FILE", config.path().join("config"))
                .env("AWS_SHARED_CREDENTIALS_FILE", credentials.path())
                .env("AWS_PROFILE", case)
                .output()
                .unwrap()
                .status
                .success()
        })
    })
    .await
    .unwrap();
    assert_eq!(outcomes, [true; 2]);
    let (headers, body) = calls.try_recv().unwrap();
    let authorization = headers[header::AUTHORIZATION].to_str().unwrap();
    assert!(authorization.starts_with(&format!("AWS4-HMAC-SHA256 Credential={PROFILE}/")));
    assert!(authorization.contains("/us-west-2/textract/aws4_request"));
    assert_eq!(
        body,
        json!({"Document":{"Bytes":STANDARD.encode(b"rust-empty")}})
    );
    assert!(calls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Textract provider"]
async fn textract_matches_published_document_and_line_contract() {
    let (endpoint, mut calls, server) = fixture().await;
    let reference = published_provider(
        "MOLECULE_TEST_TEXTRACT_JS_MODULE",
        "textract-reference.mjs",
        [endpoint.clone(), STANDARD.encode(OCR_IMAGE)],
    )
    .await;
    let analytics = Arc::new(Registry::default());
    let (reported, mut failures) = mpsc::unbounded_channel();
    analytics.bond(ANALYTICS, Arc::new(FailureReceiver(reported)));
    let rust = Textract::new(credentials(), config(endpoint))
        .unwrap()
        .with_failure_tracking(Arc::new(BondFailures::attached(&analytics)));
    let options = Options {
        language: Some("de".to_owned()),
    };
    let recognize = |data, mime_type| rust.recognize(Input { data, mime_type }, &options);
    let png = recognize(OCR_IMAGE, "image/png").await.unwrap();
    let empty = recognize(b"rust-empty", "image/jpg").await.unwrap();
    let failure = recognize(b"rust-error", "image/jpeg").await.unwrap_err();
    assert_eq!(failure, HttpError::Rejected(403));
    let invalid = recognize(OCR_IMAGE, "image/tiff").await.unwrap_err();
    assert_eq!(invalid, HttpError::InvalidRequest);
    let recorded = tokio::time::timeout(Duration::from_secs(2), failures.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recorded.name, "bond.failure");
    assert_eq!(
        json!(recorded.properties),
        json!({"bond":"ocr-textract","operation":"recognize","errorName":"AwsTextractHttp403"}),
    );
    assert_eq!(
        reference,
        json!({"png":png,"empty":empty,"rejected":true,"invalid":true})
    );
    let observed: Vec<_> = std::iter::from_fn(|| calls.try_recv().ok()).collect();
    assert_eq!(observed.len(), 6);
    for (published, native) in observed[..3].iter().zip(&observed[3..]) {
        assert_eq!(published.1, native.1);
        assert_eq!(published.0["x-amz-target"], native.0["x-amz-target"]);
    }
    server.abort();
}

#[tokio::test]
#[ignore = "requires an AWS account authorized for Translate"]
async fn amazon_translate_live_lists_languages_and_translates_synthetic_text() {
    let provider = AmazonTranslate::from_env().unwrap();
    let languages = provider.supported_languages(None).await.unwrap();
    assert!(languages.iter().any(|language| language.language == "de"));
    let mut request =
        TranslateParams::new(Text::One("Good morning, Rust fixture.".to_owned()), "de");
    request.source_lang = Some("en".to_owned());
    request.protect = vec!["Rust fixture".to_owned()];
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(result.translations.len(), 1);
    let translated = &result.translations[0];
    assert!(translated.text.contains("Rust fixture"));
    assert!(translated.text.to_lowercase().contains("morgen"));
    assert_eq!(translated.detected_source_lang, "en");
}

#[tokio::test]
#[ignore = "requires an AWS account authorized for Textract"]
async fn textract_live_recognizes_synthetic_printed_text() {
    let provider = Textract::from_env().unwrap();
    let result = provider
        .recognize(
            Input {
                data: OCR_IMAGE,
                mime_type: "image/png",
            },
            &Options::default(),
        )
        .await
        .unwrap();
    assert!(result.text.to_uppercase().contains("RUST OCR FIXTURE"));
    assert_eq!(result.pages.len(), 1);
    assert!(
        result.pages[0]
            .confidence
            .is_some_and(|score| score > 0.75 && score <= 1.0)
    );
}
