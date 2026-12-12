use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::moderation::{Classifier, ModerationProviders, Options};
use molecule_api::secrets::Definitions;
use molecule_api_moderation::{
    DEFAULT_SERVICES_URL, MOLECULE_MAX_IMAGE_BYTES, MOLECULE_MAX_TEXT_CHARS, Molecule,
    MoleculeConfig, OpenAi, OpenAiConfig,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

mod report_provider;

type Calls = mpsc::UnboundedReceiver<(String, HeaderMap, Value)>;

async fn openai(
    State(observed): State<mpsc::UnboundedSender<(String, HeaderMap, Value)>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let reply=match body["input"][0]["text"].as_str() {
        Some("rust-invalid-result")=>Json(json!({"results":[]})).into_response(),
        Some("rust-refused")=>(StatusCode::TOO_MANY_REQUESTS,"rust-synthetic-openai-token").into_response(),
        _=>Json(json!({"results":[{"flagged":true,"categories":{"harassment":true,"harassment/threatening":false,"violence":false},"category_scores":{"harassment":0.91,"harassment/threatening":0.5,"violence":0.1}}]})).into_response(),
    };
    observed
        .send((uri.path().to_owned(), headers, body))
        .unwrap();
    reply
}

async fn hosted(
    State(observed): State<mpsc::UnboundedSender<(String, HeaderMap, Value)>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let reply = match body["content"].as_str() {
        Some("rust-over-budget") => (StatusCode::PAYMENT_REQUIRED,Json(json!({"errorKey":"broker.error.budgetExceeded","error":"rust-synthetic-project-token"}))).into_response(),
        Some("rust-gateway-error") => (StatusCode::BAD_GATEWAY, "<invalid gateway response>").into_response(),
        Some("rust-invalid-result") => Json(json!({"flagged":false,"categories":"rust-private"})).into_response(),
        Some("rust-invalid-object") => Json(json!([])).into_response(),
        Some("rust-invalid-json") => (StatusCode::OK, "rust-private").into_response(),
        Some("rust-delayed-retry") => (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "2.1")], Json(json!({"errorKey":null,"code":"broker.error.rateLimited"}))).into_response(),
        Some("rust-unknown-key") => (StatusCode::SERVICE_UNAVAILABLE, [(header::RETRY_AFTER, "rust-private")], Json(json!({"errorKey":"broker.error.rustPrivate","code":"broker.error.disabled"}))).into_response(),
        Some("rust-redirect") => (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, "/api/v1/services/moderation/check-image")]).into_response(),
        Some("rust-slow") => {
            observed.send((uri.path().to_owned(), headers, body)).unwrap();
            tokio::time::sleep(Duration::from_millis(500)).await;
            return Json(json!({"flagged":false,"categories":[]})).into_response();
        }
        _ => Json(json!({"flagged":false,"categories":[{"category":"violence","flagged":false,"score":0.1}]})).into_response(),
    };
    observed
        .send((uri.path().to_owned(), headers, body))
        .unwrap();
    reply
}

async fn fixture() -> (String, Calls, tokio::task::JoinHandle<()>) {
    let (observed, requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/moderations", post(openai))
        .route("/api/v1/services/moderation/check", post(hosted))
        .route("/api/v1/services/moderation/check-image", post(hosted))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, requests, server)
}

#[tokio::test]
async fn openai_classifier_applies_filter_threshold_and_image_data_url() {
    let (url, mut requests, server) = fixture().await;
    let provider = OpenAi::new(
        Some("rust-openai-fixture"),
        OpenAiConfig {
            base_url: format!("{url}/v1/"),
            ..OpenAiConfig::default()
        },
    )
    .unwrap();
    let registry = Registry::default();
    let moderation = ModerationProviders::new(&registry);
    moderation.set_classifier(Arc::new(provider)).unwrap();
    assert!(moderation.provider().is_none());
    let classifier = moderation.require_classifier().unwrap();
    let text = classifier
        .check("Rust fixture text", &Options::default())
        .await
        .unwrap();
    assert!(text.flagged);
    assert_eq!(
        text.categories
            .iter()
            .map(|category| category.category.as_str())
            .collect::<Vec<_>>(),
        ["harassment", "harassment/threatening", "violence"]
    );
    let (path, headers, body) = requests.try_recv().unwrap();
    assert_eq!(path, "/v1/moderations");
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-openai-fixture");
    assert_eq!(
        body,
        json!({"model":"omni-moderation-latest","input":[{"type":"text","text":"Rust fixture text"}]})
    );
    let include = Options {
        categories: vec!["harassment/threatening".to_owned()],
        threshold: None,
        context: None,
    };
    assert!(
        !classifier
            .check("rust-input", &include)
            .await
            .unwrap()
            .flagged
    );
    requests.try_recv().unwrap();
    let include = Options {
        threshold: Some(0.5),
        ..include
    };
    let image = classifier
        .check_image(b"rust-image-fixture", Some("image/png"), &include)
        .await
        .unwrap();
    assert!(image.flagged);
    assert_eq!(image.categories.len(), 1);
    assert_eq!(image.categories[0].score, 0.5);
    let (_, _, body) = requests.try_recv().unwrap();
    assert_eq!(body["input"][0]["type"], "image_url");
    assert_eq!(
        body["input"][0]["image_url"]["url"],
        format!(
            "data:image/png;base64,{}",
            STANDARD.encode(b"rust-image-fixture")
        )
    );
    let error = classifier
        .check("rust-invalid-result", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::InvalidResponse);
    requests.try_recv().unwrap();
    let error = classifier
        .check("rust-refused", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(429));
    assert!(!format!("{error:?}").contains("rust-synthetic-openai-token"));
    server.abort();
}

#[tokio::test]
async fn hosted_classifier_preserves_wire_options_size_limits_and_service_error_keys() {
    let (url, mut requests, server) = fixture().await;
    let options = || MoleculeConfig {
        services_url: format!("{url}/api/v1/services/"),
        ..MoleculeConfig::default()
    };
    let provider = Molecule::new(Some("rust-project-fixture"), options()).unwrap();
    let selection = Options {
        categories: vec!["violence".to_owned()],
        threshold: Some(0.7),
        context: Some("rust-unused-context".to_owned()),
    };
    assert!(
        !provider
            .check("Rust fixture text", &selection)
            .await
            .unwrap()
            .flagged
    );
    let (path, headers, body) = requests.try_recv().unwrap();
    assert_eq!(path, "/api/v1/services/moderation/check");
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-project-fixture"
    );
    assert_eq!(
        body,
        json!({"content":"Rust fixture text","categories":["violence"],"threshold":0.7})
    );
    let result = provider
        .check_image(b"rust-image-fixture", None, &Options::default())
        .await
        .unwrap();
    assert_eq!(result.categories[0].score, 0.1);
    let (path, _, body) = requests.try_recv().unwrap();
    assert_eq!(path, "/api/v1/services/moderation/check-image");
    assert_eq!(
        body,
        json!({"image":STANDARD.encode(b"rust-image-fixture"),"mimeType":"image/jpeg"})
    );
    let error = provider
        .check("rust-over-budget", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(402));
    assert_eq!(
        error.error_key.as_deref(),
        Some("broker.error.budgetExceeded")
    );
    assert!(!format!("{error:?}").contains("rust-synthetic-project-token"));
    requests.try_recv().unwrap();
    let error = provider
        .check("rust-gateway-error", &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(502));
    assert_eq!(error.error_key, None);
    requests.try_recv().unwrap();
    let image = vec![0; 4 * 1024 * 1024 + 1];
    let error = provider
        .check_image(&image, None, &Options::default())
        .await
        .unwrap_err();
    assert_eq!(error.kind, HttpError::Rejected(413));
    assert_eq!(
        error.error_key.as_deref(),
        Some("hostedServices.error.inputTooLarge")
    );
    let unconfigured = Molecule::new(None, options()).unwrap();
    assert_eq!(
        unconfigured
            .check("Rust fixture text", &Options::default())
            .await
            .unwrap_err()
            .error_key
            .as_deref(),
        Some("hostedServices.error.tokenInvalid")
    );
    assert!(requests.try_recv().is_err());
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule moderation provider"]
async fn hosted_classifier_matches_published_wire_failures_and_setup() {
    let (url, mut requests, server) = fixture().await;
    let config = || MoleculeConfig {
        services_url: format!("{url}/api/v1/services///"),
        ..MoleculeConfig::default()
    };
    let endpoint = config().services_url;
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_MODERATION_JS_MODULE").unwrap();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/molecule-reference.mjs"
            ))
            .arg(module)
            .arg(endpoint)
            .env_remove("MOLECULE_API_KEY")
            .env_remove("MOLECULE_SERVICES_URL")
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

    let definitions = Definitions::default();
    Molecule::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        reference["setup"],
        json!({
            "name": "molecule", "base": DEFAULT_SERVICES_URL,
            "limits": {"maxTextChars": MOLECULE_MAX_TEXT_CHARS, "maxImageBytes": MOLECULE_MAX_IMAGE_BYTES},
            "secret": {"key": key.key, "required": key.required, "description": key.description,
                       "helpUrl": key.help_url, "example": key.example}
        })
    );
    for entry in reference["endpoints"].as_array().unwrap() {
        let endpoint = entry[0].as_str().unwrap();
        assert_eq!(
            Molecule::new(
                Some("rust-project-fixture"),
                MoleculeConfig {
                    services_url: endpoint.to_owned(),
                    ..MoleculeConfig::default()
                }
            )
            .is_ok(),
            entry[1].as_bool().unwrap(),
            "{endpoint}"
        );
    }

    let provider = Molecule::new(Some("rust-project-fixture"), config()).unwrap();
    assert_eq!(provider.name(), "molecule");
    let selected = Options {
        categories: vec!["violence".to_owned()],
        threshold: Some(0.0),
        context: Some("rust-context-is-not-forwarded".to_owned()),
    };
    let results = [
        provider.check("rust-benign-text", &selected).await.unwrap(),
        provider
            .check_image(b"rust-image-fixture", None, &Options::default())
            .await
            .unwrap(),
        provider
            .check_image(b"rust-image-fixture", Some("image/png"), &selected)
            .await
            .unwrap(),
    ];
    assert_eq!(json!(results), reference["results"]);

    let unconfigured = Molecule::new(Some(""), config()).unwrap();
    let no_key = unconfigured
        .check("rust-no-key", &Options::default())
        .await
        .unwrap_err();
    let too_large = provider
        .check_image(
            &vec![0; MOLECULE_MAX_IMAGE_BYTES + 1],
            None,
            &Options::default(),
        )
        .await
        .unwrap_err();
    let short_timeout = Molecule::new(
        Some("rust-project-fixture"),
        MoleculeConfig {
            timeout: Duration::from_millis(150),
            ..config()
        },
    )
    .unwrap();
    let mut failures = vec![no_key, too_large];
    for query in [
        "rust-over-budget",
        "rust-gateway-error",
        "rust-invalid-result",
        "rust-invalid-object",
        "rust-invalid-json",
        "rust-delayed-retry",
        "rust-unknown-key",
        "rust-redirect",
    ] {
        failures.push(
            provider
                .check(query, &Options::default())
                .await
                .unwrap_err(),
        );
    }
    failures.push(
        short_timeout
            .check("rust-slow", &Options::default())
            .await
            .unwrap_err(),
    );
    let normalized: Vec<_> = failures
        .into_iter()
        .map(|failure| {
            let HttpError::Rejected(status) = failure.kind else {
                panic!("expected a service refusal")
            };
            assert!(!format!("{failure:?}").contains("rust-private"));
            json!([status, failure.error_key, failure.retry_after_seconds])
        })
        .collect();
    assert_eq!(json!(normalized), reference["failures"]);
    for invalid in [f64::NAN, -0.1, 1.1] {
        assert_eq!(
            provider
                .check(
                    "rust-invalid-threshold",
                    &Options {
                        threshold: Some(invalid),
                        ..Options::default()
                    }
                )
                .await
                .unwrap_err()
                .kind,
            HttpError::InvalidRequest
        );
    }
    let mut wire = Vec::new();
    while let Ok((path, headers, mut body)) = requests.try_recv() {
        if let Some(threshold) = body["threshold"].as_f64() {
            body["threshold"] = json!(threshold);
        }
        wire.push(json!([
            path,
            headers[header::AUTHORIZATION].to_str().unwrap(),
            body
        ]));
    }
    assert_eq!(wire.len(), 24);
    assert_eq!(wire[..12], wire[12..]);
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured OpenAI credentials and checks one benign synthetic phrase"]
async fn openai_moderation_live_classifies_synthetic_text() {
    let provider = OpenAi::from_environment().expect("OpenAI moderation configuration unavailable");
    let result = provider
        .check(
            "Welcome to the Rust fixture. Thank you for your help.",
            &Options::default(),
        )
        .await
        .unwrap_or_else(|error| panic!("OpenAI moderation text failed: {error}"));
    assert!(!result.flagged);
    assert!(!result.categories.is_empty());
}

#[tokio::test]
#[ignore = "requires configured OpenAI credentials and checks a synthetic white PNG"]
async fn openai_moderation_live_classifies_a_synthetic_image() {
    let provider = OpenAi::from_environment().expect("OpenAI moderation configuration unavailable");
    let image=STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAXklEQVR4nO3PMQ0AMAzAsPInvYLYYVWKESTzjhsd8KsBrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BbQHKU9LC7/CP1AAAAABJRU5ErkJggg==").unwrap();
    let result = provider
        .check_image(&image, Some("image/png"), &Options::default())
        .await
        .unwrap_or_else(|error| panic!("OpenAI moderation image failed: {error}"));
    assert!(!result.flagged);
    assert!(!result.categories.is_empty());
}
