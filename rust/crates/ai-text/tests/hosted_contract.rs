use std::{
    future::pending,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::http::HttpError;
use molecule_api_ai_text::{
    TextError,
    summarization::{
        SummarizeInput, Summarizer, SummaryFormat,
        hosted::{Hosted, HostedConfig},
    },
};
use serde_json::{Value, json};

#[tokio::test]
async fn hosted_summarization_sends_exact_protocol_to_loopback_and_sanitizes_refusal() {
    let called = Arc::new(AtomicUsize::new(0));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/api/v1/services/", listener.local_addr().unwrap());
    let router = Router::new()
        .route("/api/v1/services/summarization/summarize", post(summarize))
        .with_state(called.clone());
    let worker = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let config = || HostedConfig {
        endpoint: endpoint.clone(),
        timeout: Duration::from_secs(5),
    };
    let provider = Hosted::new(Some("rust-hosted-summary-fixture"), config()).unwrap();
    assert_eq!(provider.name(), "molecule");
    let reply = provider
        .summarize(SummarizeInput {
            text: "rust-example".into(),
            max_length: Some(30),
            max_words: Some(8),
            sentences: Some(1),
            attempts: Some(2),
            format: Some(SummaryFormat::Tldr),
            focus: Some("rust-focus".into()),
            model: Some("must-remain-local".into()),
            provider: Some("must-remain-local".into()),
            ..SummarizeInput::default()
        })
        .await
        .unwrap();
    assert_eq!(reply.summary, "Rust fixture passed.");
    assert_eq!(reply.within_cap, Some(true));
    assert_eq!(reply.usage.unwrap().input_tokens, 8);
    for (text, status, key) in [
        (
            "rust-quota",
            402,
            Some("hostedServices.error.allowanceExceeded"),
        ),
        ("rust-unauthorized", 401, None),
        ("rust-gateway", 503, None),
        (
            "rust-bad-response",
            200,
            Some("hostedServices.error.invalidResponse"),
        ),
    ] {
        assert_eq!(
            provider.summarize(input(text)).await,
            Err(TextError::Service {
                status,
                error_key: key.map(str::to_owned),
            })
        );
    }
    assert_eq!(called.load(Ordering::Relaxed), 5);

    let missing = Hosted::new(None, config()).unwrap();
    assert_eq!(
        missing.summarize(input("rust-credentials-missing")).await,
        Err(TextError::Service {
            status: 401,
            error_key: Some("hostedServices.error.tokenInvalid".into())
        })
    );
    assert_eq!(
        provider.summarize(input(&"🦀".repeat(50_001))).await,
        Err(TextError::Service {
            status: 413,
            error_key: Some("hostedServices.error.inputTooLarge".into())
        })
    );
    let mut invalid = input("rust-invalid");
    invalid.attempts = Some(6);
    assert_eq!(
        provider.summarize(invalid).await,
        Err(TextError::Service {
            status: 400,
            error_key: Some("hostedServices.error.invalidInput".into())
        })
    );
    let cancelled = input("rust-cancelled");
    cancelled.cancellation.cancel();
    assert_eq!(
        provider.summarize(cancelled).await,
        Err(TextError::Cancelled)
    );
    assert_eq!(called.load(Ordering::Relaxed), 5);
    let short_timeout = Hosted::new(
        Some("rust-hosted-summary-fixture"),
        HostedConfig {
            endpoint,
            timeout: Duration::from_millis(40),
        },
    )
    .unwrap();
    assert!(matches!(
        short_timeout.summarize(input("rust-timeout")).await,
        Err(TextError::Transport(HttpError::TimedOut))
    ));
    assert!(matches!(
        Hosted::new(
            Some("rust-fixture"),
            HostedConfig {
                endpoint: "http://summary.example.test/".into(),
                ..HostedConfig::default()
            }
        ),
        Err(HttpError::InvalidConfiguration)
    ));
    worker.abort();
}

async fn summarize(
    State(called): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    called.fetch_add(1, Ordering::Relaxed);
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-hosted-summary-fixture"
    );
    match body["text"].as_str().unwrap() {
        "rust-example" => {
            assert_eq!(
                body,
                json!({
                    "text":"rust-example","maxLength":30,"maxWords":8,"sentences":1,"attempts":2,"format":"tldr","focus":"rust-focus"
                })
            );
            Json(json!({"summary":"Rust fixture passed.","withinCap":true,"attempts":1,"usage":{"inputTokens":8,"outputTokens":4}})).into_response()
        }
        "rust-quota" => (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({
                "error":"opaque upstream detail","errorKey":"hostedServices.error.allowanceExceeded"
            })),
        )
            .into_response(),
        "rust-unauthorized" => (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "error":"opaque upstream detail","errorKey":"external.trace.raw"
            })),
        )
            .into_response(),
        "rust-gateway" => (
            StatusCode::SERVICE_UNAVAILABLE,
            "<html>proxy unavailable</html>",
        )
            .into_response(),
        "rust-bad-response" => Json(json!({"summary":12})).into_response(),
        "rust-timeout" => pending::<Response>().await,
        _ => panic!("unexpected fixture request"),
    }
}

fn input(text: &str) -> SummarizeInput {
    SummarizeInput {
        text: text.into(),
        ..SummarizeInput::default()
    }
}
