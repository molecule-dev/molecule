use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use molecule_api::{
    ai_translation::{LanguageType, Text, TranslateParams, Translator},
    http::HttpError,
};
use molecule_api_ai_translation_madlad::{Config, Madlad, target_code};
use serde_json::{Value, json};

#[derive(Default)]
struct Observed {
    languages: AtomicUsize,
    received: Mutex<Vec<String>>,
}

#[tokio::test]
async fn madlad_caches_languages_retries_and_preserves_protected_text_through_all_passes() {
    let (provider, observed) = service().await;
    let (source, target) = tokio::join!(
        provider.supported_languages(Some(LanguageType::Source)),
        provider.supported_languages(Some(LanguageType::Target))
    );
    let languages = source.unwrap();
    assert_eq!(languages, target.unwrap());
    assert_eq!(
        languages
            .iter()
            .map(|language| language.language.as_str())
            .collect::<Vec<_>>(),
        ["en", "zh_Hant", "ms_Arab"]
    );
    assert_eq!(observed.languages.load(Ordering::SeqCst), 2);
    assert_eq!(target_code(" ms_Arab ", &["ms_Arab".to_owned()]), "ms_Arab");
    assert_eq!(target_code("ZH-hk", &[]), "zh_Hant");
    assert_eq!(target_code("pt-BR", &[]), "pt");
    let originals = vec![
        "Keep <<MARK>>".to_owned(),
        "  Break <<MARK>> and <<MARK>>  ".to_owned(),
    ];
    let mut params = TranslateParams::new(Text::Many(originals.clone()), "zh-TW");
    params.source_lang = Some("en".to_owned());
    params.protect = vec!["<<MARK".into(), "<<MARK>>".into(), "<<MARK>>".into()];
    let result = provider.translate(&params).await.unwrap();
    assert_eq!(
        result
            .translations
            .iter()
            .map(|item| (item.text.as_str(), item.detected_source_lang.as_str()))
            .collect::<Vec<_>>(),
        [
            ("Conserve <<MARK>>", "en"),
            ("  Briser <<MARK>> et <<MARK>>  ", "en"),
        ]
    );
    let usage = provider.usage().await.unwrap();
    assert_eq!(
        usage.character_count,
        originals
            .iter()
            .map(|text| text.encode_utf16().count() as u64)
            .sum::<u64>()
    );
    assert!(usage.character_limit.is_none());
    let requests = observed.received.lock().unwrap();
    assert_eq!(
        requests.as_slice(),
        [
            "Keep [0]",
            "  Break [0] and [1]  ",
            "  Break <x0/> and <x1/>  ",
            "  Break ⟦0⟧ and ⟦1⟧  ",
            "Break",
            "and"
        ]
    );
    assert_eq!(observed.languages.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn madlad_refuses_unsupported_targets_and_inconsistent_sidecar_results() {
    let (provider, observed) = service().await;
    let params = TranslateParams::new(Text::One("Fixture".into()), "rust-unsupported");
    assert_eq!(
        provider.translate(&params).await,
        Err(HttpError::InvalidRequest)
    );
    assert!(observed.received.lock().unwrap().is_empty());
    let params = TranslateParams::new(Text::One("malformed".into()), "zh-hant");
    assert_eq!(
        provider.translate(&params).await,
        Err(HttpError::InvalidResponse)
    );
    assert_eq!(observed.received.lock().unwrap().as_slice(), ["malformed"]);
    assert!(
        Madlad::new(
            Some("rust-fixture"),
            Config {
                base_url: "http://public.test".into(),
                ..Config::default()
            }
        )
        .is_err()
    );
}

async fn service() -> (Madlad, Arc<Observed>) {
    let state = Arc::new(Observed::default());
    let app = Router::new()
        .route("/sidecar/languages", get(languages))
        .route("/sidecar/translate", post(translate))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/sidecar", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let config = Config {
        base_url,
        first_retry_after: Duration::from_millis(1),
        batch_size: 1,
        beam_size: 2,
        max_length: 96,
        ..Config::default()
    };
    (Madlad::new(Some("rust-fixture"), config).unwrap(), state)
}

async fn languages(
    State(state): State<Arc<Observed>>,
    headers: HeaderMap,
) -> (StatusCode, Json<Value>) {
    assert_eq!(headers["authorization"], "Bearer rust-fixture");
    if state.languages.fetch_add(1, Ordering::SeqCst) == 0 {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"Restarting"})),
        );
    }
    (
        StatusCode::OK,
        Json(json!({"languages":["en", "zh_Hant", "ms_Arab"]})),
    )
}

async fn translate(
    State(state): State<Arc<Observed>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer rust-fixture");
    assert_eq!(body["target"], "zh_Hant");
    assert_eq!(body["beamSize"], 2);
    assert_eq!(body["maxLength"], 96);
    let texts = body["texts"].as_array().unwrap();
    assert_eq!(texts.len(), 1);
    let text = texts[0].as_str().unwrap();
    state.received.lock().unwrap().push(text.to_owned());
    let translated = match text {
        "Keep [0]" => "Conserve [0]",
        "Break" => "Briser",
        "and" => "et",
        "malformed" => return Json(json!({"translations":[]})),
        _ => "Dropped markers",
    };
    Json(json!({"translations":[translated]}))
}
