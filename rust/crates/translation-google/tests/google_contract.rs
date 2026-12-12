use std::{
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use molecule_api::{
    ai_translation::{LanguageType, TRANSLATION, TagHandling, Text, TranslateParams, Translator},
    bond::Registry,
    http::HttpError,
};
use molecule_api_translation_google::{GoogleConfig, GoogleTranslate};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

type Call = (String, HeaderMap, Value);

struct Fixture {
    calls: mpsc::UnboundedSender<Call>,
    list_attempts: AtomicU8,
}

async fn vendor(
    State(observed): State<Arc<Fixture>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    bytes: Bytes,
) -> Response {
    let path = uri.path_and_query().unwrap().as_str().to_owned();
    let body: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    let reply = if uri.path().ends_with("/languages") {
        if observed.list_attempts.fetch_add(1, Ordering::Relaxed) == 0 {
            (
                StatusCode::FORBIDDEN,
                Json(json!({"error":{"message":"User Rate Limit Exceeded"}})),
            )
                .into_response()
        } else {
            Json(
                json!({"data":{"languages":[{"language":"de","name":"German"},{"language":"en"}]}}),
            )
            .into_response()
        }
    } else if body["q"][0] == "rust-denied" {
        (StatusCode::FORBIDDEN, "rust-credential-echo").into_response()
    } else if body["q"][0] == "rust-malformed" {
        Json(json!({"data":{"translations":[]}})).into_response()
    } else {
        let translations = body["q"].as_array().unwrap().iter().map(|value| {
            let text = value.as_str().unwrap().replace(
                "<span translate=\"no\">0</span>", "<span translate=\"no\"> 0 </span>"
            );
            json!({"translatedText":format!("{text} &#x1F310; &apos;"),"detectedSourceLanguage":"en"})
        }).collect::<Vec<_>>();
        Json(json!({"data":{"translations":translations}})).into_response()
    };
    observed.calls.send((path, headers, body)).unwrap();
    reply
}

async fn fixture() -> (
    String,
    mpsc::UnboundedReceiver<Call>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, calls) = mpsc::unbounded_channel();
    let router = Router::new()
        .route("/wire/language/translate/v2", post(vendor))
        .route("/wire/language/translate/v2/languages", get(vendor))
        .with_state(Arc::new(Fixture {
            calls: observed,
            list_attempts: AtomicU8::default(),
        }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/wire", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base_url, calls, server)
}

#[tokio::test]
async fn google_translate_redacts_credentials_preserves_markup_and_retries_rate_limited_lists() {
    let (base_url, mut calls, server) = fixture().await;
    let registry = Registry::default();
    registry.bond_named(
        TRANSLATION,
        "google",
        Arc::new(
            GoogleTranslate::new(
                "rust-google-key",
                GoogleConfig {
                    base_url,
                    retry_delay: Duration::from_millis(1),
                    ..GoogleConfig::default()
                },
            )
            .unwrap(),
        ),
    );
    let provider = registry.require_named(TRANSLATION, "google").unwrap();
    let languages = provider
        .supported_languages(Some(LanguageType::Source))
        .await
        .unwrap();
    assert_eq!(languages[0].name, "German");
    assert_eq!(languages[1].name, "en");
    for _ in 0..2 {
        let (target, headers, body) = calls.try_recv().unwrap();
        assert_eq!(target, "/wire/language/translate/v2/languages?target=en");
        assert_eq!(headers["x-goog-api-key"], "rust-google-key");
        assert_eq!(body, Value::Null);
    }
    let input = "Say <ready> & rust-token rust-token";
    let mut request = TranslateParams::new(Text::One(input.to_owned()), "de");
    request.protect = vec!["rust".to_owned(), "rust-token".to_owned()];
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(
        result.translations[0].text,
        "Say <ready> &  rust-token  rust-token 🌐 '"
    );
    assert_eq!(result.translations[0].detected_source_lang, "en");
    let (path, _, body) = calls.try_recv().unwrap();
    assert_eq!(path, "/wire/language/translate/v2");
    assert_eq!(
        body,
        json!({
            "q":["Say &lt;ready&gt; &amp; <span translate=\"no\">0</span> <span translate=\"no\">1</span>"],
            "target":"de","format":"html"
        })
    );
    request.text = Text::One("<strong>rust-token &amp; text</strong>".to_owned());
    request.tag_handling = Some(TagHandling::Html);
    request.source_lang = Some("en".to_owned());
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(
        result.translations[0].text,
        "<strong> rust-token  &amp; text</strong> &#x1F310; &apos;"
    );
    assert_eq!(calls.try_recv().unwrap().2["source"], "en");
    let usage = provider.usage().await.unwrap();
    assert_eq!(
        serde_json::to_value(usage).unwrap(),
        json!({
            "characterCount": input.encode_utf16().count()+"<strong>rust-token &amp; text</strong>".len(),
            "characterLimit":null
        })
    );
    let failure = provider
        .translate(&TranslateParams::new(
            Text::One("rust-denied".to_owned()),
            "de",
        ))
        .await
        .unwrap_err();
    assert_eq!(failure, HttpError::Rejected(403));
    assert!(!format!("{failure:?}").contains("rust-credential-echo"));
    calls.try_recv().unwrap();
    assert!(calls.try_recv().is_err());
    let malformed = TranslateParams::new(Text::One("rust-malformed".to_owned()), "de");
    assert_eq!(
        provider.translate(&malformed).await.unwrap_err(),
        HttpError::InvalidResponse
    );
    server.abort();
}

#[tokio::test]
async fn google_translate_splits_by_count_and_utf16_length() {
    let (base_url, mut calls, server) = fixture().await;
    let provider = GoogleTranslate::new(
        "rust-google-key",
        GoogleConfig {
            base_url,
            ..GoogleConfig::default()
        },
    )
    .unwrap();
    let many = TranslateParams::new(
        Text::Many((0..129).map(|i| format!("rust-item-{i}")).collect()),
        "de",
    );
    let result = provider.translate(&many).await.unwrap();
    assert_eq!(result.translations.len(), 129);
    assert_eq!(
        calls.try_recv().unwrap().2["q"].as_array().unwrap().len(),
        128
    );
    assert_eq!(calls.try_recv().unwrap().2["q"], json!(["rust-item-128"]));
    let large = TranslateParams::new(
        Text::Many(vec!["🌐".repeat(7_500), "🌐".repeat(6_000)]),
        "de",
    );
    let result = provider.translate(&large).await.unwrap();
    assert_eq!(result.translations.len(), 2);
    assert_eq!(
        calls.try_recv().unwrap().2["q"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        calls.try_recv().unwrap().2["q"].as_array().unwrap().len(),
        1
    );
    assert!(calls.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires a Google Cloud Translation project credential"]
async fn google_translate_live_lists_languages_and_translates_a_protected_synthetic_phrase() {
    let provider = GoogleTranslate::from_env().unwrap();
    let languages = provider.supported_languages(None).await.unwrap();
    assert!(languages.iter().any(|language| language.language == "de"));
    let mut request =
        TranslateParams::new(Text::One("Good morning, Rust fixture.".to_owned()), "de");
    request.protect = vec!["Rust fixture".to_owned()];
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(result.translations.len(), 1);
    let translated = &result.translations[0];
    assert!(translated.text.contains("Rust fixture"));
    assert!(translated.text.to_lowercase().contains("morgen"));
    assert_eq!(translated.detected_source_lang, "en");
}
