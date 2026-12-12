use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{path::Path, process::Command};

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::ai_translation::{
    Formality, LanguageType, ModelType, TRANSLATION, TagHandling, Text, TranslateParams, Translator,
};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::secrets::Definitions;
use molecule_api_translation_deepl::{Config, DeepL};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[derive(Clone)]
struct Fixture {
    calls: mpsc::UnboundedSender<(String, HeaderMap, Value)>,
    retries: Arc<AtomicUsize>,
}

async fn translate(
    State(fixture): State<Fixture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let input = body["text"].as_array().unwrap();
    let first = input[0].as_str().unwrap();
    let reply=match first {
        "rust-retry" if fixture.retries.fetch_add(1,Ordering::Relaxed)==0 => (StatusCode::TOO_MANY_REQUESTS,[(header::RETRY_AFTER,"0")],"retry").into_response(),
        "rust-quota" => (StatusCode::from_u16(456).unwrap(),"error with rust-credential-fixture").into_response(),
        "rust-unexpected-count" => Json(json!({"translations":[]})).into_response(),
        "rust-missing <x>0</x>" => Json(json!({"translations":[{"text":"missing tag","detected_source_language":"EN"}]})).into_response(),
        "rust-moved <x>0</x> <x>1</x>" => Json(json!({"translations":[{"text":"<x> 1</x> &amp; <x>0 </x>","detected_source_language":"EN"}]})).into_response(),
        _ => Json(json!({"translations":input.iter().map(|text|json!({"text":text,"detected_source_language":"EN"})).collect::<Vec<_>>()})).into_response(),
    };
    fixture
        .calls
        .send(("translate".to_owned(), headers, body))
        .unwrap();
    reply
}

async fn metadata(
    State(fixture): State<Fixture>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let reply = if uri.path().ends_with("usage") {
        json!({"character_count":12,"character_limit":500000})
    } else {
        json!([{"language":"DE","name":"German","supports_formality":true},{"language":"EN","name":"English"}])
    };
    fixture
        .calls
        .send((
            uri.path_and_query().unwrap().to_string(),
            headers,
            Value::Null,
        ))
        .unwrap();
    Json(reply).into_response()
}

async fn listener() -> (
    String,
    mpsc::UnboundedReceiver<(String, HeaderMap, Value)>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let fixture = Fixture {
        calls: observed,
        retries: Arc::new(AtomicUsize::new(0)),
    };
    let app = Router::new()
        .route("/v2/translate", post(translate))
        .route("/v2/usage", get(metadata))
        .route("/v2/languages", get(metadata))
        .with_state(fixture);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, requests, task)
}

#[tokio::test]
#[ignore = "requires the pinned published DeepL translation provider"]
async fn deepl_matches_published_batches_options_retries_and_metadata() {
    let module = std::env::var_os("MOLECULE_TEST_DEEPL_JS_MODULE")
        .expect("set the published DeepL provider entry point");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/deepl-reference.mjs");
    let (reference_base, mut reference_calls, reference_task) = listener().await;
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(fixture)
            .arg(module)
            .arg(reference_base)
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published DeepL translation fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let definitions = Definitions::default();
    DeepL::register_secrets(&definitions);
    let secret = &reference["secrets"][0];
    let definition = definitions.get(secret["key"].as_str().unwrap()).unwrap();
    assert_eq!(secret["description"], definition.description);
    assert_eq!(secret["required"], definition.required);
    assert_eq!(secret["helpUrl"], json!(definition.help_url));
    assert_eq!(secret["example"], json!(definition.example));

    let (base, mut calls, task) = listener().await;
    let provider = DeepL::new(
        "rust-deepl-fixture:fx",
        Config {
            base_url: Some(base),
            default_formality: Formality::More,
            default_model_type: ModelType::QualityOptimized,
            ..Config::default()
        },
    )
    .unwrap();
    let translate = |text: &str| TranslateParams::new(Text::One(text.to_owned()), "DE");
    let empty = provider
        .translate(&TranslateParams::new(Text::Many(Vec::new()), "DE"))
        .await
        .unwrap();
    let mut inputs = vec!["rust < & {{rust_name}} and {{rust_name}} &lt;".to_owned()];
    inputs.extend((0..51).map(|index| format!("rust-fixture-{index}")));
    let mut batch = TranslateParams::new(Text::Many(inputs), "DE");
    batch.source_lang = Some("EN".to_owned());
    batch.preserve_formatting = Some(false);
    batch.glossary_id = Some("rust-glossary".to_owned());
    batch.context = Some("rust-context".to_owned());
    batch.protect = ["rust_name", "{{rust_name}}", "&lt;", ""]
        .map(str::to_owned)
        .to_vec();
    let batch = provider.translate(&batch).await.unwrap();
    let mut markup = translate("<p>{{rust_a}} &lt;</p>");
    markup.tag_handling = Some(TagHandling::Html);
    markup.protect = vec!["{{rust_a}}".to_owned()];
    markup.formality = Some(Formality::Default);
    markup.model_type = Some(ModelType::LatencyOptimized);
    let markup = provider.translate(&markup).await.unwrap();
    let retry = provider.translate(&translate("rust-retry")).await.unwrap();
    assert_eq!(
        provider.translate(&translate("rust-quota")).await,
        Err(HttpError::Rejected(456))
    );
    let target = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap();
    let source = provider.supported_languages(None).await.unwrap();
    let usage = provider.usage().await.unwrap();
    for (name, value) in [
        ("empty", json!(empty)),
        ("batch", json!(batch)),
        ("markup", json!(markup)),
        ("retry", json!(retry)),
        ("target", json!(target)),
        ("source", json!(source)),
        ("usage", json!(usage)),
    ] {
        assert_eq!(reference[name], value, "DeepL response mismatch for {name}");
    }
    for _ in 0..9 {
        let (reference_path, reference_headers, reference_body) =
            reference_calls.try_recv().unwrap();
        let (path, headers, body) = calls.try_recv().unwrap();
        assert_eq!(path, reference_path);
        assert_eq!(body, reference_body);
        assert!(headers[header::AUTHORIZATION] == reference_headers[header::AUTHORIZATION]);
        assert_eq!(
            headers.get(header::CONTENT_TYPE),
            reference_headers.get(header::CONTENT_TYPE)
        );
    }
    assert!(calls.try_recv().is_err());
    assert!(reference_calls.try_recv().is_err());
    task.abort();
    reference_task.abort();
}

#[tokio::test]
async fn deepl_batches_text_and_preserves_overlapping_placeholders_and_markup() {
    let (base, mut observed, task) = listener().await;
    let provider = DeepL::new(
        "rust-deepl-fixture:fx",
        Config {
            base_url: Some(base),
            default_formality: Formality::More,
            default_model_type: ModelType::QualityOptimized,
            ..Config::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    registry.bond(TRANSLATION, Arc::new(provider));
    let provider = registry.require(TRANSLATION).unwrap();
    assert_eq!(provider.name(), "deepl");
    assert!(
        provider
            .translate(&TranslateParams::new(Text::Many(Vec::new()), "DE"))
            .await
            .unwrap()
            .translations
            .is_empty()
    );
    assert!(observed.try_recv().is_err());
    let special = "rust < & {{rust_name}} and {{rust_name}} &lt;";
    let mut batch = vec![special.to_owned()];
    batch.extend((0..51).map(|i| format!("rust-fixture-{i}")));
    let mut params = TranslateParams::new(Text::Many(batch.clone()), "DE");
    params.source_lang = Some("EN".to_owned());
    params.preserve_formatting = Some(false);
    params.glossary_id = Some("rust-glossary".to_owned());
    params.context = Some("rust-context".to_owned());
    params.protect = vec![
        "rust_name".to_owned(),
        "{{rust_name}}".to_owned(),
        "&lt;".to_owned(),
        "".to_owned(),
    ];
    let reply = provider.translate(&params).await.unwrap();
    assert_eq!(
        reply
            .translations
            .iter()
            .map(|translation| &translation.text)
            .collect::<Vec<_>>(),
        batch.iter().collect::<Vec<_>>()
    );
    let (path, headers, first) = observed.try_recv().unwrap();
    let (_, _, second) = observed.try_recv().unwrap();
    assert_eq!(path, "translate");
    assert_eq!(
        headers[header::AUTHORIZATION],
        "DeepL-Auth-Key rust-deepl-fixture:fx"
    );
    assert_eq!(first["text"].as_array().unwrap().len(), 50);
    assert_eq!(second["text"].as_array().unwrap().len(), 2);
    assert_eq!(
        first["text"][0],
        "rust &lt; &amp; <x>0</x> and <x>1</x> <x>2</x>"
    );
    assert_eq!(first["ignore_tags"], json!(["x"]));
    assert_eq!(first["tag_handling"], "xml");
    assert_eq!(first["target_lang"], "DE");
    assert_eq!(first["source_lang"], "EN");
    assert_eq!(first["formality"], "more");
    assert_eq!(first["model_type"], "quality_optimized");
    assert_eq!(first["preserve_formatting"], false);
    assert_eq!(first["glossary_id"], "rust-glossary");
    assert_eq!(first["context"], "rust-context");

    let mut reordered = TranslateParams::new(
        Text::One("rust-moved {{rust_a}} {{rust_b}}".to_owned()),
        "DE",
    );
    reordered.protect = vec!["{{rust_a}}".to_owned(), "{{rust_b}}".to_owned()];
    let result = provider.translate(&reordered).await.unwrap();
    observed.try_recv().unwrap();
    assert_eq!(result.translations[0].text, " {{rust_b}} & {{rust_a}} ");

    let mut markup = TranslateParams::new(
        Text::One("<p><x>0</x> {{rust_a}} &lt;</p>".to_owned()),
        "DE",
    );
    markup.protect = vec!["{{rust_a}}".to_owned()];
    markup.tag_handling = Some(TagHandling::Html);
    let result = provider.translate(&markup).await.unwrap();
    let (_, _, body) = observed.try_recv().unwrap();
    assert_eq!(body["tag_handling"], "html");
    assert_eq!(body["ignore_tags"], json!(["xx"]));
    assert_eq!(
        result.translations[0].text,
        "<p><x>0</x> {{rust_a}} &lt;</p>"
    );

    let mut missing = TranslateParams::new(Text::One("rust-missing {{rust_a}}".to_owned()), "DE");
    missing.protect = vec!["{{rust_a}}".to_owned()];
    assert_eq!(
        provider.translate(&missing).await,
        Err(HttpError::InvalidResponse)
    );
    task.abort();
}

#[tokio::test]
async fn deepl_maps_usage_and_languages_retries_rate_limits_and_redacts_refusals() {
    let (base, mut observed, task) = listener().await;
    let provider = DeepL::new(
        "rust-deepl-fixture",
        Config {
            base_url: Some(base),
            ..Config::default()
        },
    )
    .unwrap();
    let usage = provider.usage().await.unwrap();
    assert_eq!(
        (usage.character_count, usage.character_limit),
        (12, Some(500000))
    );
    assert_eq!(observed.try_recv().unwrap().0, "/v2/usage");
    let languages = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap();
    assert_eq!(languages[0].language, "DE");
    assert_eq!(languages[0].supports_formality, Some(true));
    assert_eq!(languages[1].supports_formality, None);
    assert_eq!(observed.try_recv().unwrap().0, "/v2/languages?type=target");
    let request = |text: &str| TranslateParams::new(Text::One(text.to_owned()), "DE");
    assert_eq!(
        provider
            .translate(&request("rust-retry"))
            .await
            .unwrap()
            .translations[0]
            .text,
        "rust-retry"
    );
    for _ in 0..2 {
        let (_, _, body) = observed.try_recv().unwrap();
        assert_eq!(body, json!({"target_lang":"DE","text":["rust-retry"]}));
    }
    let error = provider
        .translate(&request("rust-quota"))
        .await
        .unwrap_err();
    assert_eq!(error, HttpError::Rejected(456));
    assert!(!format!("{error:?}").contains("rust-credential-fixture"));
    assert_eq!(
        provider.translate(&request("rust-unexpected-count")).await,
        Err(HttpError::InvalidResponse)
    );
    task.abort();
}

#[tokio::test]
#[ignore = "requires configured DeepL credentials and translates one synthetic phrase"]
async fn deepl_live_translates_and_preserves_literal_placeholder() {
    let provider = DeepL::from_environment().expect("DeepL configuration unavailable");
    let mut request = TranslateParams::new(
        Text::One("Welcome {{rust_name}} & thank you.".to_owned()),
        "DE",
    );
    request.protect = vec!["{{rust_name}}".to_owned()];
    let result = provider
        .translate(&request)
        .await
        .unwrap_or_else(|error| panic!("DeepL translation failed: {error}"));
    assert_eq!(result.translations.len(), 1);
    assert_eq!(result.translations[0].detected_source_lang, "EN");
    assert!(result.translations[0].text.contains("{{rust_name}}"));
    assert!(!result.translations[0].text.contains("Welcome"));
}

#[tokio::test]
#[ignore = "requires configured DeepL credentials for language and usage reads"]
async fn deepl_live_reads_supported_languages_and_usage() {
    let provider = DeepL::from_environment().expect("DeepL configuration unavailable");
    provider
        .usage()
        .await
        .unwrap_or_else(|error| panic!("DeepL usage read failed: {error}"));
    let languages = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap_or_else(|error| panic!("DeepL languages read failed: {error}"));
    assert!(
        languages
            .iter()
            .any(|entry| entry.language == "DE" && !entry.name.is_empty())
    );
}

#[tokio::test]
async fn deepl_registers_secrets_validates_config_and_rejects_invalid_requests() {
    let definitions = Definitions::default();
    DeepL::register_secrets(&definitions);
    let definition = definitions.get("DEEPL_API_KEY").unwrap();
    assert!(definition.required);
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://www.deepl.com/en/your-account/keys")
    );
    assert_eq!(definition.example.as_deref(), Some("279a2e9d-...:fx"));

    assert_eq!(
        DeepL::new("", Config::default()).err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        DeepL::new(
            "rust-deepl-fixture",
            Config {
                base_url: Some("http://example.test".to_owned()),
                ..Config::default()
            },
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        DeepL::new(
            "rust-deepl-fixture",
            Config {
                base_url: Some("https://api.deepl.com?foo=bar".to_owned()),
                ..Config::default()
            },
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert_eq!(
        DeepL::new(
            "rust-deepl-fixture",
            Config {
                timeout: std::time::Duration::ZERO,
                ..Config::default()
            },
        )
        .err(),
        Some(HttpError::InvalidConfiguration)
    );
    assert!(DeepL::new("rust-deepl-fixture:fx", Config::default()).is_ok());
    assert!(DeepL::new("rust-deepl-fixture", Config::default()).is_ok());

    let (base, mut observed, task) = listener().await;
    let provider = DeepL::new(
        "rust-deepl-fixture",
        Config {
            base_url: Some(base),
            ..Config::default()
        },
    )
    .unwrap();
    assert_eq!(
        provider
            .translate(&TranslateParams::new(Text::One("hello".to_owned()), ""))
            .await,
        Err(HttpError::InvalidRequest)
    );
    assert!(observed.try_recv().is_err());
    task.abort();
}

#[tokio::test]
async fn deepl_retries_transient_statuses_handles_options_and_decodes_entities_strictly() {
    let calls = Arc::new(AtomicUsize::new(0));
    let observed_bodies = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let observed_paths = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    let app_calls = calls.clone();
    let app_bodies = observed_bodies.clone();
    let app_paths = observed_paths.clone();
    let app = Router::new()
        .route(
            "/v2/translate",
            post(move |Json(body): Json<Value>| {
                let calls = app_calls.clone();
                let bodies = app_bodies.clone();
                async move {
                    let first = body["text"][0].as_str().unwrap().to_owned();
                    bodies.lock().unwrap().push(body);
                    let attempt = calls.fetch_add(1, Ordering::Relaxed);
                    match first.as_str() {
                        "rust-529" if attempt == 0 => (
                            StatusCode::from_u16(529).unwrap(),
                            [(header::RETRY_AFTER, "0")],
                        )
                            .into_response(),
                        "rust-exhaust" => (
                            StatusCode::TOO_MANY_REQUESTS,
                            [(header::RETRY_AFTER, "0")],
                        )
                            .into_response(),
                        "rust-403" => StatusCode::FORBIDDEN.into_response(),
                        "rust-dup <x>0</x>" => Json(json!({
                            "translations": [{"text": "<x>0</x> <x>0</x>", "detected_source_language": "EN"}]
                        }))
                        .into_response(),
                        "rust-oob <x>0</x>" => Json(json!({
                            "translations": [{"text": "<x>9</x>", "detected_source_language": "EN"}]
                        }))
                        .into_response(),
                        "rust-entities <x>0</x>" => Json(json!({
                            "translations": [{
                                "text": "&#39; &#x27; &quot; &apos; &nbsp; &#+65; &#x+41; &unknown; &#99999999; &lt;x&gt;0&lt;/x&gt; <x>0</x>",
                                "detected_source_language": "EN"
                            }]
                        }))
                        .into_response(),
                        other => Json(json!({
                            "translations": [{"text": other, "detected_source_language": "EN"}]
                        }))
                        .into_response(),
                    }
                }
            }),
        )
        .route(
            "/v2/languages",
            get(move |OriginalUri(uri): OriginalUri| {
                let paths = app_paths.clone();
                async move {
                    paths
                        .lock()
                        .unwrap()
                        .push(uri.path_and_query().unwrap().to_string());
                    Json(json!([{"language": "EN", "name": "English"}]))
                }
            }),
        );
    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", tcp.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(tcp, app).await.unwrap() });

    let provider = DeepL::new(
        "rust-deepl-fixture",
        Config {
            base_url: Some(base),
            default_formality: Formality::More,
            default_model_type: ModelType::QualityOptimized,
            ..Config::default()
        },
    )
    .unwrap();

    // Transient 529 retries and succeeds on second attempt.
    let ok = provider
        .translate(&TranslateParams::new(
            Text::One("rust-529".to_owned()),
            "DE",
        ))
        .await
        .unwrap();
    assert_eq!(ok.translations[0].text, "rust-529");
    assert_eq!(calls.load(Ordering::Relaxed), 2);

    // Retry exhaustion stops after 4 total attempts (1 initial + 3 retries).
    calls.store(0, Ordering::Relaxed);
    assert_eq!(
        provider
            .translate(&TranslateParams::new(
                Text::One("rust-exhaust".to_owned()),
                "DE"
            ))
            .await,
        Err(HttpError::Rejected(429))
    );
    assert_eq!(calls.load(Ordering::Relaxed), 4);

    // Non-retryable 403 fails on first attempt.
    calls.store(0, Ordering::Relaxed);
    assert_eq!(
        provider
            .translate(&TranslateParams::new(
                Text::One("rust-403".to_owned()),
                "DE"
            ))
            .await,
        Err(HttpError::Rejected(403))
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);

    // Param-level default overrides omit formality and model_type on the wire.
    let mut override_params = TranslateParams::new(Text::One("rust-override".to_owned()), "FR");
    override_params.formality = Some(Formality::Default);
    override_params.model_type = Some(ModelType::LatencyOptimized);
    override_params.preserve_formatting = Some(true);
    override_params.tag_handling = Some(TagHandling::Xml);
    override_params.source_lang = Some(String::new());
    override_params.glossary_id = Some(String::new());
    override_params.context = Some(String::new());
    provider.translate(&override_params).await.unwrap();
    let wire = observed_bodies.lock().unwrap().last().unwrap().clone();
    assert!(wire.get("formality").is_none());
    assert!(wire.get("model_type").is_none());
    assert!(wire.get("source_lang").is_none());
    assert!(wire.get("glossary_id").is_none());
    assert!(wire.get("context").is_none());
    assert_eq!(wire["preserve_formatting"], true);
    assert_eq!(wire["tag_handling"], "xml");

    // Duplicate & out-of-range placeholders fail strictly.
    let mut dup = TranslateParams::new(Text::One("rust-dup {{a}}".to_owned()), "DE");
    dup.protect = vec!["{{a}}".to_owned()];
    assert_eq!(
        provider.translate(&dup).await,
        Err(HttpError::InvalidResponse)
    );
    let mut oob = TranslateParams::new(Text::One("rust-oob {{a}}".to_owned()), "DE");
    oob.protect = vec!["{{a}}".to_owned()];
    assert_eq!(
        provider.translate(&oob).await,
        Err(HttpError::InvalidResponse)
    );

    // Strict entity decoding: valid decimal/hex/named entities decode, leading '+' in numeric entities is NOT decoded, and literal &lt;x&gt;0&lt;/x&gt; is not substituted.
    let mut ent = TranslateParams::new(Text::One("rust-entities {{a}}".to_owned()), "DE");
    ent.protect = vec!["{{a}}".to_owned()];
    let decoded = provider.translate(&ent).await.unwrap();
    assert_eq!(
        decoded.translations[0].text,
        "' ' \" ' \u{a0} &#+65; &#x+41; &unknown; &#99999999; <x>0</x> {{a}}"
    );

    // Languages without type and with Source type.
    provider.supported_languages(None).await.unwrap();
    provider
        .supported_languages(Some(LanguageType::Source))
        .await
        .unwrap();
    assert_eq!(
        observed_paths.lock().unwrap().as_slice(),
        ["/v2/languages", "/v2/languages?type=source"]
    );
    server.abort();
}
