use std::{
    process::Command,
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
use molecule_api_ai_translation_madlad::{
    Config, Madlad,
    protect::{MARKER_FORMS, Pieces, translatable},
    target_code,
};
use serde_json::{Value, json};

struct Observed {
    languages: AtomicUsize,
    catalog: Vec<String>,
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
    let (base_url, state) = loopback(["en", "zh_Hant", "ms_Arab"].map(str::to_owned).into()).await;
    (client(base_url), state)
}

fn client(base_url: String) -> Madlad {
    let config = Config {
        base_url: format!("{base_url}///"),
        first_retry_after: Duration::from_millis(1),
        batch_size: 1,
        beam_size: 2,
        max_length: 96,
        ..Config::default()
    };
    Madlad::new(Some("rust-fixture"), config).unwrap()
}

async fn loopback(catalog: Vec<String>) -> (String, Arc<Observed>) {
    let state = Arc::new(Observed {
        languages: AtomicUsize::new(0),
        catalog,
        received: Mutex::default(),
    });
    let app = Router::new()
        .route("/sidecar/languages", get(languages))
        .route("/sidecar/translate", post(translate))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/sidecar", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base_url, state)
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
    (StatusCode::OK, Json(json!({"languages":state.catalog})))
}

async fn translate(
    State(state): State<Arc<Observed>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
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
        "Keep tolerant [0]" => "Conserve tolerant [\u{00a0}0\u{feff}]",
        "Nice 🙂 [0]" => "Beau 🙂 [0]",
        "Break" => "Briser",
        "and" => "et",
        "malformed" => return (StatusCode::OK, Json(json!({"translations":[]}))),
        "Reject route fixture" => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"rust-rejected"})),
            );
        }
        _ => "Dropped markers",
    };
    (StatusCode::OK, Json(json!({"translations":[translated]})))
}

#[tokio::test]
#[ignore = "requires the pinned published MADLAD provider"]
async fn madlad_matches_published_language_catalog_batches_and_unicode_protection() {
    let catalog: Value = serde_json::from_str(include_str!("../src/language_names.json")).unwrap();
    let catalog: Vec<_> = catalog["languages"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    assert_eq!(catalog.len(), 493);
    let (endpoint, native_observed) = loopback(catalog.clone()).await;
    let native = client(endpoint);
    assert_eq!(native.name(), "madlad");
    let empty = native
        .translate(&TranslateParams::new(Text::Many(Vec::new()), "rust-absent"))
        .await
        .unwrap();
    let (source, target) = tokio::join!(
        native.supported_languages(Some(LanguageType::Source)),
        native.supported_languages(Some(LanguageType::Target))
    );
    let texts = [
        "Keep tolerant <<MARK>>",
        "\u{feff}Break <<MARK>> \u{0345} <<MARK>>  ",
        "Nice 🙂 <<MARK>>",
    ]
    .map(str::to_owned);
    let mut params = TranslateParams::new(Text::Many(texts.to_vec()), "\u{feff}zh-TW\u{feff}");
    params.source_lang = Some("en-GB".to_owned());
    params.protect = ["<<MARK", "<<MARK>>", "<<MARK>>"].map(str::to_owned).into();
    let translation = native.translate(&params).await.unwrap();
    assert_eq!(
        translation.translations[1].text,
        "\u{feff}Briser <<MARK>> \u{0345} <<MARK>>  "
    );
    assert_eq!(
        native
            .translate(&TranslateParams::new(
                Text::One("Unsupported fixture".into()),
                "rust-unsupported"
            ))
            .await,
        Err(HttpError::InvalidRequest)
    );
    assert_eq!(
        native
            .translate(&TranslateParams::new(
                Text::One("Reject route fixture".into()),
                "zh-TW"
            ))
            .await,
        Err(HttpError::Rejected(400))
    );
    let usage = native.usage().await.unwrap();

    let (reference_endpoint, reference_observed) = loopback(catalog).await;
    let module = std::env::var_os("MOLECULE_TEST_MADLAD_JS_MODULE")
        .expect("set the published MADLAD module path");
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").expect("node is in PATH"))
            .env("MOLECULE_TEST_MADLAD_JS_MODULE", module)
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/madlad_reference.mjs"
            ))
            .arg(&reference_endpoint)
            .arg(serde_json::to_string(&texts).unwrap())
            .output()
            .expect("the published MADLAD fixture starts")
    })
    .await
    .unwrap();
    assert!(output.status.success(), "published MADLAD fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let pieces = Pieces::new(
        " before <<MARK>> + (x) after <<MARK>> ",
        &["<<MARK".into(), "<<MARK>>".into(), "(x)".into()],
    )
    .unwrap();
    let protection: Vec<_> = MARKER_FORMS
        .iter()
        .map(|form| {
            let reordered = [2, 1, 0].map(|i| form.write(i)).join("|");
            let absent = [1, 1, 2].map(|i| form.write(i)).join("|");
            json!({
                "format": form.name(),
                "masked": form.mask(&pieces),
                "intact": form.intact(&reordered, &pieces),
                "duplicate": form.intact(&absent, &pieces),
                "reordered": form.unmask(&reordered, &pieces),
                "unknown": form.unmask(&form.write(8), &pieces),
            })
        })
        .collect();
    let kinds = [" ", "\u{0345}", "ǅ", "Ⅲ"].map(translatable);
    let native = json!({
        "empty": empty,
        "source": source.unwrap(),
        "target": target.unwrap(),
        "translation": translation,
        "usage": usage,
        "protection": protection,
        "assembled": pieces.assemble(&mut ["avant", "après"].into_iter().map(str::to_owned)),
        "pieces": {"pieces":pieces.segments(), "originals":pieces.originals()},
        "kinds": kinds,
    });
    assert_eq!(native, reference);
    assert_eq!(native_observed.languages.load(Ordering::SeqCst), 2);
    assert_eq!(reference_observed.languages.load(Ordering::SeqCst), 2);
    let native_requests = native_observed.received.lock().unwrap();
    let reference_requests = reference_observed.received.lock().unwrap();
    assert_eq!(*native_requests, *reference_requests);
    assert_eq!(native_requests.len(), 7);
}
