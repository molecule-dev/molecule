use std::{process::Command, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use molecule_api::{
    bond::Registry,
    document_text::{
        DOCUMENT_TEXT, Document, DocumentTextError, DocumentTextProvider, MAX_PAGES,
        MAX_PASSWORD_CHARS, MAX_PDF_BYTES, MAX_TEXT_CHARS, Options, PageLimit, extract,
    },
    secrets::Definitions,
};
use molecule_api_document_text_providers::{DEFAULT_SERVICES_URL, Hosted, HostedOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[tokio::test]
async fn document_text_bond_posts_pdf_base64_and_carries_page_options_and_metadata() {
    let (endpoint, _observed, server) = stub().await;
    let registry = Registry::default();
    let input = || Document {
        data: b"%PDF-rust-synthetic",
        password: Some("rust-fixture-password"),
    };
    assert!(matches!(
        extract(&registry, input(), Options::default()).await,
        Err(DocumentTextError::MissingProvider)
    ));
    let provider = Hosted::new(
        Some("rust-document-fixture"),
        HostedOptions {
            endpoint,
            ..HostedOptions::default()
        },
    )
    .unwrap();
    registry.bond(DOCUMENT_TEXT, Arc::new(provider));
    let result = extract(
        &registry,
        input(),
        Options {
            max_pages: Some(PageLimit::new(1).unwrap()),
            include_pages: Some(true),
        },
    )
    .await
    .unwrap();
    assert_eq!(result.text, "rust first page");
    assert_eq!(result.page_count, 2);
    assert_eq!(result.pages_omitted, 1);
    assert_eq!(result.pages[0].page_number, 1);
    assert_eq!(
        result.info.and_then(|info| info.title).as_deref(),
        Some("rust fixture")
    );

    let result = extract(
        &registry,
        input(),
        Options {
            max_pages: None,
            include_pages: Some(false),
        },
    )
    .await
    .unwrap();
    assert_eq!(result.text, "rust first page\n\nrust second page");
    assert!(result.pages.is_empty());
    assert_eq!(result.pages_omitted, 2);
    server.abort();
}

#[tokio::test]
async fn document_text_keeps_error_keys_and_omits_upstream_payloads_from_errors() {
    let (endpoint, _observed, server) = stub().await;
    let options = || HostedOptions {
        endpoint: endpoint.clone(),
        ..HostedOptions::default()
    };
    let unauthenticated = Hosted::new(None, options()).unwrap();
    let default = Options::default();
    assert!(matches!(
        unauthenticated.extract(Document { data: b"%PDF-rust-synthetic", password: None }, default).await,
        Err(DocumentTextError::Service { status: 401, key: Some(key), .. }) if key == "hostedServices.error.tokenInvalid"
    ));
    let provider = Hosted::new(Some("rust-document-fixture"), options()).unwrap();
    assert!(matches!(
        provider
            .extract(
                Document {
                    data: b"",
                    password: None
                },
                default
            )
            .await,
        Err(DocumentTextError::Service { status: 400, .. })
    ));
    assert!(matches!(
        provider
            .extract(
                Document {
                    data: &vec![0; MAX_PDF_BYTES + 1],
                    password: None
                },
                default
            )
            .await,
        Err(DocumentTextError::Service { status: 413, .. })
    ));
    assert!(PageLimit::new(501).is_err());
    assert!(PageLimit::new(0).is_err());

    let refusal = provider
        .extract(
            Document {
                data: b"rust-403",
                password: None,
            },
            default,
        )
        .await
        .expect_err("fixture gateway returned a refusal");
    assert!(matches!(
        &refusal,
        DocumentTextError::Service { status: 403, key: Some(key), .. } if key == "broker.error.scopeInsufficient"
    ));
    assert!(!refusal.to_string().contains("rust-private-fixture-message"));
    assert!(matches!(
        provider.extract(Document { data: b"rust-malformed", password: None }, default).await,
        Err(DocumentTextError::Service { status: 502, key: Some(key), .. }) if key == "hostedServices.error.upstreamFailed"
    ));
    assert!(
        Hosted::new(
            Some("rust-document-fixture"),
            HostedOptions {
                endpoint: "http://example.com/services".to_owned(),
                ..HostedOptions::default()
            }
        )
        .is_err()
    );
    server.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published Molecule document-text provider"]
async fn hosted_document_text_matches_published_requests_refusals_and_metadata() {
    let (endpoint, mut requests, task) = stub().await;
    let explicit = || HostedOptions {
        endpoint: endpoint.clone(),
        ..HostedOptions::default()
    };
    let module = std::env::var_os("MOLECULE_TEST_MOLECULE_DOCUMENT_TEXT_JS_MODULE").unwrap();
    let fixture = endpoint.clone();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/molecule-reference.mjs"
            ))
            .arg(module)
            .arg(fixture)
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
    Hosted::register_secrets(&definitions);
    let key = definitions.get("MOLECULE_API_KEY").unwrap();
    assert_eq!(
        reference["setup"],
        json!({
            "name": "molecule", "base": DEFAULT_SERVICES_URL,
            "limits": {"maxPdfBytes": MAX_PDF_BYTES, "maxTextChars": MAX_TEXT_CHARS,
                       "maxPages": MAX_PAGES, "maxPasswordChars": MAX_PASSWORD_CHARS},
            "secret": {"key": key.key, "required": key.required, "description": key.description,
                       "helpUrl": key.help_url, "example": key.example}
        })
    );
    for entry in reference["endpoints"].as_array().unwrap() {
        let endpoint = entry[0].as_str().unwrap();
        assert_eq!(
            Hosted::new(
                Some("rust-document-fixture"),
                HostedOptions {
                    endpoint: endpoint.to_owned(),
                    ..HostedOptions::default()
                }
            )
            .is_ok(),
            entry[1].as_bool().unwrap(),
            "{endpoint}"
        );
    }
    let provider = Hosted::new(Some("rust-document-fixture"), explicit()).unwrap();
    let keyless = Hosted::new(None, explicit()).unwrap();
    let input = |data: &'static [u8]| Document {
        data,
        password: None,
    };
    let protected = || Document {
        data: b"%PDF-rust-synthetic",
        password: Some("rust-fixture-password"),
    };
    let default = Options::default();
    let include = Options {
        max_pages: Some(PageLimit::new(1).unwrap()),
        include_pages: Some(true),
    };
    let omit = Options {
        include_pages: Some(false),
        ..Options::default()
    };
    let results = [
        provider
            .extract(input(b"%PDF-rust-plain"), default)
            .await
            .unwrap(),
        provider.extract(protected(), include).await.unwrap(),
        provider.extract(protected(), omit).await.unwrap(),
    ];
    assert_eq!(json!(results), reference["results"]);

    let long_password = "🚀".repeat(MAX_PASSWORD_CHARS / 2 + 1);
    let mut failures = vec![
        keyless
            .extract(input(b"%PDF-rust-plain"), default)
            .await
            .unwrap_err(),
        provider.extract(input(b""), default).await.unwrap_err(),
        provider
            .extract(
                Document {
                    data: &vec![0; MAX_PDF_BYTES + 1],
                    password: None,
                },
                default,
            )
            .await
            .unwrap_err(),
        provider
            .extract(
                Document {
                    password: Some(""),
                    ..input(b"%PDF-rust-plain")
                },
                default,
            )
            .await
            .unwrap_err(),
        provider
            .extract(
                Document {
                    password: Some(&long_password),
                    ..input(b"%PDF-rust-plain")
                },
                default,
            )
            .await
            .unwrap_err(),
    ];
    for data in [
        b"rust-403".as_slice(),
        b"rust-retry",
        b"rust-unknown-key",
        b"rust-no-json",
        b"rust-bad-result",
        b"rust-big-error",
        b"rust-big-success",
        b"rust-redirect",
    ] {
        failures.push(provider.extract(input(data), default).await.unwrap_err());
    }
    let limited = Hosted::new(
        Some("rust-document-fixture"),
        HostedOptions {
            timeout: Duration::from_millis(150),
            ..explicit()
        },
    )
    .unwrap();
    failures.push(
        limited
            .extract(input(b"rust-slow"), default)
            .await
            .unwrap_err(),
    );
    for error in &failures {
        assert!(!format!("{error:?}").contains("rust-private-fixture-message"));
    }
    let failures: Vec<_> = failures
        .into_iter()
        .map(|error| {
            let DocumentTextError::Service {
                status,
                key,
                retry_after_seconds,
            } = error
            else {
                panic!("expected a hosted service failure")
            };
            json!([status, key, retry_after_seconds])
        })
        .collect();
    assert_eq!(json!(failures), reference["failures"]);

    let mut wire = Vec::new();
    while let Ok(request) = requests.try_recv() {
        wire.push(request);
    }
    assert_eq!(wire.len(), 24);
    assert_eq!(wire[..12], wire[12..]);
    task.abort();
}

async fn stub() -> (
    String,
    mpsc::UnboundedReceiver<Value>,
    tokio::task::JoinHandle<()>,
) {
    let (observed, requests) = mpsc::unbounded_channel();
    let inbound = Router::new()
        .route("/api/v1/services/pdf/to-text", post(reply))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!(
        "http://{}/api/v1/services///",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move { axum::serve(listener, inbound).await.unwrap() });
    (endpoint, requests, server)
}

async fn reply(
    State(observed): State<mpsc::UnboundedSender<Value>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    use base64::{Engine, engine::general_purpose::STANDARD};
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value == "Bearer rust-document-fixture")
    );
    observed
        .send(json!([
            headers[header::AUTHORIZATION].to_str().unwrap(),
            body
        ]))
        .unwrap();
    let decoded = STANDARD.decode(body["pdf"].as_str().unwrap()).unwrap();
    match decoded.as_slice() {
        b"rust-403" => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "rust-private-fixture-message",
                "errorKey": "broker.error.scopeInsufficient",
            })),
        ).into_response(),
        b"rust-malformed" => (
            StatusCode::OK,
            Json(json!({
                "text": "rust fixture", "pages": [], "pageCount": 2, "pagesOmitted": 0, "truncated": false,
            })),
        ).into_response(),
        b"%PDF-rust-plain" => {
            assert!(body.get("options").is_none());
            Json(json!({"text":"rust first page","pages":[{"pageNumber":1,"text":"rust first page"}],"pageCount":1,"pagesOmitted":0,"truncated":false,"info":{"title":"rust fixture","author":"rust author"}})).into_response()
        }
        b"rust-retry" => (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "3.2")], Json(json!({"errorKey":"rust-private-fixture-message","code":"broker.error.rateLimited"}))).into_response(),
        b"rust-unknown-key" => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"errorKey":"broker.error.scopeRequired"}))).into_response(),
        b"rust-no-json" => (StatusCode::OK,"rust-private-fixture-message").into_response(),
        b"rust-bad-result" => Json(json!({"pageCount":2})).into_response(),
        b"rust-big-error" => (StatusCode::BAD_GATEWAY, Json(json!({"errorKey":"broker.error.disabled","data":"x".repeat(8192)}))).into_response(),
        b"rust-big-success" => Json(json!({"text":"x".repeat(8 * 1024 * 1024),"pageCount":2})).into_response(),
        b"rust-redirect" => (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, "/api/v1/services/pdf/to-text")]).into_response(),
        b"rust-slow" => {
            tokio::time::sleep(Duration::from_millis(500)).await;
            (StatusCode::BAD_GATEWAY, "rust-private-fixture-message").into_response()
        }
        b"%PDF-rust-synthetic" => {
            assert!(body["options"]["password"] == "rust-fixture-password");
            let omitted = body["options"]["includePages"] == false;
            let limited = body["options"]["maxPages"] == 1;
            assert!(omitted || limited);
            (
                StatusCode::OK,
                Json(json!({
                    "text": if omitted { "rust first page\n\nrust second page" } else { "rust first page" },
                    "pages": if omitted { json!([]) } else { json!([{"pageNumber":1,"text":"rust first page"}]) },
                    "pageCount":2, "truncated":false, "pagesOmitted":if omitted { 2 } else { 1 },
                    "info":{"title":"rust fixture"},
                })),
            ).into_response()
        }
        _ => (StatusCode::BAD_REQUEST, Json(json!({}))).into_response(),
    }
}
