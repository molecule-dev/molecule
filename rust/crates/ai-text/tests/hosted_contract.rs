use std::{
    future::pending,
    process::Command,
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
use molecule_api::{http::HttpError, secrets::Definitions};
use molecule_api_ai_text::{
    TextError,
    summarization::{
        SummarizeInput, SummarizeResult, Summarizer, SummaryFormat,
        hosted::{
            Hosted, HostedConfig, MAX_ATTEMPTS, MAX_FOCUS_CHARS, MAX_LENGTH, MAX_SENTENCES,
            MAX_TEXT_CHARS, MAX_WORDS,
        },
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
        ("rust-quota", 402, Some("hostedServices.error.allowance")),
        ("rust-unauthorized", 401, None),
        ("rust-gateway", 503, None),
        (
            "rust-bad-response",
            502,
            Some("hostedServices.error.invalidResponse"),
        ),
    ] {
        assert_eq!(
            provider.summarize(input(text)).await,
            Err(TextError::Service {
                status,
                error_key: key.map(str::to_owned),
                retry_after_seconds: None,
            })
        );
    }
    assert_eq!(called.load(Ordering::Relaxed), 5);

    let missing = Hosted::new(None, config()).unwrap();
    assert_eq!(
        missing.summarize(input("rust-credentials-missing")).await,
        Err(TextError::Service {
            status: 401,
            error_key: Some("hostedServices.error.tokenInvalid".into()),
            retry_after_seconds: None,
        })
    );
    assert_eq!(
        provider.summarize(input(&"🦀".repeat(50_001))).await,
        Err(TextError::Service {
            status: 413,
            error_key: Some("hostedServices.error.inputTooLarge".into()),
            retry_after_seconds: None,
        })
    );
    let mut invalid = input("rust-invalid");
    invalid.attempts = Some(6);
    assert_eq!(
        provider.summarize(invalid).await,
        Err(TextError::Service {
            status: 400,
            error_key: Some("hostedServices.error.invalidInput".into()),
            retry_after_seconds: None,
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
        Err(TextError::Service {
            status: 502,
            error_key: None,
            retry_after_seconds: None
        })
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
                "error":"opaque upstream detail","errorKey":"hostedServices.error.allowance"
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
        "rust-empty-response" => Json(json!([])).into_response(),
        "rust-code-and-retry" => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, "3.25")],
            Json(json!({"errorKey":"broker.error.rustPrivate","code":"broker.error.rateLimited"})),
        ).into_response(),
        "rust-date-retry" => (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "Wed, 21 Oct 2015 07:28:00 GMT")],
            "rust-upstream-private",
        ).into_response(),
        "rust-oversized-refusal" => (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({"error":"rust-upstream-private".repeat(512),"errorKey":"hostedServices.error.allowance"})),
        ).into_response(),
        "rust-oversized-success" => Json(json!({"summary":"x".repeat(8 * 1024 * 1024)})).into_response(),
        "rust-timeout" => pending::<Response>().await,
        _ => panic!("unexpected fixture request"),
    }
}

#[tokio::test]
#[ignore = "requires the pinned published hosted summarization package"]
async fn hosted_summarization_matches_the_published_gateway() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/api/v1/services/", listener.local_addr().unwrap());
    let router = Router::new()
        .route("/api/v1/services/summarization/summarize", post(summarize))
        .with_state(Arc::new(AtomicUsize::new(0)));
    let worker = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let node_endpoint = endpoint.clone();
    let reference = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/hosted-summary-reference.mjs"
            ))
            .arg(
                std::env::var_os("MOLECULE_TEST_HOSTED_SUMMARIZATION_JS_MODULE")
                    .expect("configure the hosted published package path"),
            )
            .arg(node_endpoint)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        reference.status.success(),
        "published hosted summarization fixture failed: {}",
        String::from_utf8_lossy(&reference.stderr)
    );
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();

    let config = || HostedConfig {
        endpoint: endpoint.clone(),
        ..HostedConfig::default()
    };
    let provider = Hosted::new(Some("rust-hosted-summary-fixture"), config()).unwrap();
    let mut fixtures = vec![SummarizeInput {
        text: "rust-example".into(),
        max_length: Some(30),
        max_words: Some(8),
        sentences: Some(1),
        attempts: Some(2),
        format: Some(SummaryFormat::Tldr),
        focus: Some("rust-focus".into()),
        model: Some("rust-model".into()),
        provider: Some("rust-provider".into()),
        ..SummarizeInput::default()
    }];
    fixtures.extend(
        [
            "rust-quota",
            "rust-unauthorized",
            "rust-gateway",
            "rust-bad-response",
            "rust-empty-response",
            "rust-code-and-retry",
            "rust-date-retry",
            "rust-oversized-refusal",
            "rust-oversized-success",
            "",
        ]
        .into_iter()
        .map(input),
    );
    fixtures.extend([
        input(&"🦀".repeat(50_001)),
        SummarizeInput {
            attempts: Some(6),
            ..input("rust-invalid")
        },
        SummarizeInput {
            max_words: Some(0),
            ..input("rust-invalid")
        },
        SummarizeInput {
            focus: Some("🦀".repeat(1_001)),
            ..input("rust-invalid")
        },
    ]);
    let mut results = Vec::new();
    for fixture in fixtures {
        results.push(public_result(provider.summarize(fixture).await));
    }
    let missing = Hosted::new(None, config()).unwrap();
    results.push(public_result(
        missing.summarize(input("rust-missing")).await,
    ));
    let timeout = Hosted::new(
        Some("rust-hosted-summary-fixture"),
        HostedConfig {
            timeout: Duration::from_millis(150),
            ..config()
        },
    )
    .unwrap();
    results.push(public_result(
        timeout.summarize(input("rust-timeout")).await,
    ));
    assert_eq!(results.len(), 17);
    assert_eq!(json!(results), reference["results"]);
    assert_eq!(provider.name(), reference["name"]);
    assert_eq!(HostedConfig::default().endpoint, reference["endpoint"]);
    assert_eq!(
        json!({
            "maxTextChars":MAX_TEXT_CHARS,"maxWords":MAX_WORDS,"maxLength":MAX_LENGTH,
            "maxSentences":MAX_SENTENCES,"maxAttempts":MAX_ATTEMPTS,"maxFocusChars":MAX_FOCUS_CHARS,
        }),
        reference["limits"]
    );
    let definitions = Definitions::default();
    Hosted::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        json!([{"key":key.key,"description":key.description,"required":key.required,"example":key.example,"helpUrl":key.help_url}]),
        reference["definitions"]
    );
    worker.abort();
}

fn public_result(result: Result<SummarizeResult, TextError>) -> Value {
    match result {
        Ok(summary) => json!(summary),
        Err(TextError::Service {
            status,
            error_key,
            retry_after_seconds,
        }) => {
            json!({"status":status,"errorKey":error_key,"retryAfterSeconds":retry_after_seconds})
        }
        Err(error) => panic!("unexpected hosted error: {error}"),
    }
}

fn input(text: &str) -> SummarizeInput {
    SummarizeInput {
        text: text.into(),
        ..SummarizeInput::default()
    }
}
