use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Json, Router,
    extract::State as AxumState,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use indexmap::IndexMap;
use molecule_api::{
    ai_decisions::{DecisionError, DecisionsProvider, Image, Input, Question, State},
    secrets::Definitions,
};
use molecule_api_ai_decisions_providers::{Hosted, HostedOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const FIXTURE_KEY: &str = "rust-hosted-decision-fixture-key";

fn request(state: &str) -> Input {
    Input {
        state: State::Text(state.to_owned()),
        questions: IndexMap::from([(
            "confirm".to_owned(),
            Question::YesNo {
                instructions: "Is this a synthetic example?".to_owned(),
                criteria: None,
            },
        )]),
        images: Vec::new(),
        model: Some("rust-model-override".to_owned()),
        min_confidence: Some(0.8),
        cancellation: None,
    }
}

fn error(status: u16, key: &str) -> DecisionError {
    DecisionError::Service {
        status,
        key: Some(key.to_owned()),
    }
}

#[tokio::test]
async fn hosted_decisions_preserve_surface_and_sanitize_refusals() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("fixture listener");
    let endpoint = format!(
        "http://{}/api/v1/services",
        listener.local_addr().expect("fixture address")
    );
    let hits = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route(
            "/api/v1/services/ai-decisions/decide",
            post(service_fixture),
        )
        .with_state(hits.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, router)
            .await
            .expect("fixture service");
    });
    let provider = Hosted::new(
        Some(FIXTURE_KEY),
        HostedOptions {
            endpoint: endpoint.clone(),
            ..HostedOptions::default()
        },
    )
    .expect("service provider");
    let one = provider
        .decide(request("rust-synthetic"))
        .await
        .expect("hosted response");
    assert_eq!(one.model.as_deref(), Some("rust-hosted-model"));
    assert_eq!(one.usage.expect("measured usage").input_tokens, 7);
    let paid = provider
        .decide(request("rust-payment-refusal"))
        .await
        .unwrap_err();
    assert_eq!(paid, error(402, "broker.error.billingRequired"));
    assert!(!format!("{paid:?} {paid}").contains(FIXTURE_KEY));
    let proxy = provider
        .decide(request("rust-invalid-key"))
        .await
        .unwrap_err();
    assert_eq!(
        proxy,
        DecisionError::Service {
            status: 403,
            key: None
        }
    );
    assert_eq!(
        provider.decide(request("rust-invalid-answer")).await,
        Err(DecisionError::InvalidAnswer)
    );
    assert_eq!(hits.load(Ordering::SeqCst), 4);
    let keyless = Hosted::new(
        None,
        HostedOptions {
            endpoint,
            ..HostedOptions::default()
        },
    )
    .expect("provider constructed without configured key");
    assert_eq!(
        keyless.decide(request("rust-synthetic")).await,
        Err(error(401, "hostedServices.error.tokenInvalid"))
    );
    let huge = request(&"rust-".repeat(20_001));
    assert_eq!(
        provider.decide(huge).await,
        Err(error(413, "hostedServices.error.inputTooLarge"))
    );
    let mut invalid = request("rust-invalid-image");
    invalid.images.push(Image {
        mime_type: "image/png".to_owned(),
        data: "rust-not-base64".to_owned(),
    });
    assert_eq!(
        provider.decide(invalid).await,
        Err(error(400, "hostedServices.error.invalidInput"))
    );
    assert_eq!(hits.load(Ordering::SeqCst), 4);
    server.abort();
}

#[tokio::test]
async fn hosted_registers_secrets_enforces_limits_and_handles_non_json_and_cancellation() {
    assert_eq!(
        Hosted::DEFAULT_SERVICES_URL,
        "https://api.molecule.dev/api/v1/services"
    );
    assert_eq!(Hosted::MAX_STATE_CHARS, 100_000);
    assert_eq!(Hosted::MAX_STATE_JSON_BYTES, 200_000);
    assert_eq!(Hosted::MAX_QUESTIONS, 10);
    assert_eq!(Hosted::MAX_IMAGES, 3);
    assert_eq!(Hosted::MAX_IMAGE_BYTES, 2 * 1024 * 1024);

    let definitions = Definitions::default();
    Hosted::register_secrets(&definitions);
    assert!(
        definitions
            .get("MOLECULE_API_KEY")
            .is_some_and(|d| d.required)
    );

    // Public plain-http URL is refused; private http (RFC 1918 / docker.internal) is permitted
    assert!(
        Hosted::new(
            Some(FIXTURE_KEY),
            HostedOptions {
                endpoint: "http://example.com/api/v1/services".into(),
                ..HostedOptions::default()
            }
        )
        .is_err()
    );
    assert!(
        Hosted::new(
            Some(FIXTURE_KEY),
            HostedOptions {
                endpoint: "http://host.docker.internal:4000/api/v1/services///".into(),
                ..HostedOptions::default()
            }
        )
        .is_ok()
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!(
        "http://{}/api/v1/services///",
        listener.local_addr().unwrap()
    );
    let router = Router::new().route(
        "/api/v1/services/ai-decisions/decide",
        post(|| async { (StatusCode::BAD_GATEWAY, "<html>gateway error</html>") }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let provider = Hosted::new(
        Some(FIXTURE_KEY),
        HostedOptions {
            endpoint,
            ..HostedOptions::default()
        },
    )
    .unwrap();

    // Non-JSON 502 maps to DecisionError::Service { status: 502, key: None }
    assert_eq!(
        provider.decide(request("rust-gateway")).await.unwrap_err(),
        DecisionError::Service {
            status: 502,
            key: None
        }
    );

    // > 10 questions refused locally with 413
    let mut many = request("rust");
    many.questions.clear();
    for i in 0..11 {
        many.questions.insert(
            format!("q{i}"),
            Question::YesNo {
                instructions: "check".into(),
                criteria: None,
            },
        );
    }
    assert_eq!(
        provider.decide(many).await.unwrap_err(),
        error(413, "hostedServices.error.inputTooLarge")
    );

    // 0 questions refused locally with 400
    let mut empty = request("rust");
    empty.questions.clear();
    assert_eq!(
        provider.decide(empty).await.unwrap_err(),
        error(400, "hostedServices.error.invalidInput")
    );

    // Pre-cancelled token returns Cancelled
    let mut cancelled = request("rust");
    let token = CancellationToken::new();
    token.cancel();
    cancelled.cancellation = Some(token);
    assert_eq!(
        provider.decide(cancelled).await.unwrap_err(),
        DecisionError::Cancelled
    );

    server.abort();
}

async fn service_fixture(
    AxumState(hits): AxumState<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value.as_bytes() == format!("Bearer {FIXTURE_KEY}").as_bytes())
    );
    assert!(body.get("model").is_none());
    assert_eq!(body["questions"]["confirm"]["type"], "yesNo");
    assert_eq!(body["minConfidence"], 0.8);
    hits.fetch_add(1, Ordering::SeqCst);
    match body["state"].as_str() {
        Some("rust-payment-refusal") => (StatusCode::PAYMENT_REQUIRED, Json(json!({"error":FIXTURE_KEY,"errorKey":"broker.error.billingRequired"}))).into_response(),
        Some("rust-invalid-key") => (StatusCode::FORBIDDEN, Json(json!({"error":FIXTURE_KEY,"errorKey":FIXTURE_KEY}))).into_response(),
        Some("rust-invalid-answer") => Json(json!({"answers":{"confirm":{"type":"yesNo","answer":false,"probability":0.97,"confidence":0.97}}})).into_response(),
        _ => Json(json!({
            "model":"rust-hosted-model","usage":{"inputTokens":7,"outputTokens":2},
            "answers":{"confirm":{"type":"yesNo","answer":true,"probability":0.98,"confidence":0.98,"lowConfidence":false}},
        })).into_response(),
    }
}
