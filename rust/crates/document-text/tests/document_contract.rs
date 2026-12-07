use std::sync::Arc;

use axum::{
    Json, Router,
    http::{HeaderMap, StatusCode, header},
    routing::post,
};
use molecule_api::{
    bond::Registry,
    document_text::{
        DOCUMENT_TEXT, Document, DocumentTextError, DocumentTextProvider, MAX_PDF_BYTES, Options,
        PageLimit, extract,
    },
};
use molecule_api_document_text_providers::{Hosted, HostedOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[tokio::test]
async fn document_text_bond_posts_pdf_base64_and_carries_page_options_and_metadata() {
    let (endpoint, server) = stub().await;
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
    let (endpoint, server) = stub().await;
    let options = || HostedOptions {
        endpoint: endpoint.clone(),
        ..HostedOptions::default()
    };
    let unauthenticated = Hosted::new(None, options()).unwrap();
    let default = Options::default();
    assert!(matches!(
        unauthenticated.extract(Document { data: b"%PDF-rust-synthetic", password: None }, default).await,
        Err(DocumentTextError::Service { status: 401, key: Some(key) }) if key == "hostedServices.error.tokenInvalid"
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
        DocumentTextError::Service { status: 403, key: Some(key) } if key == "broker.error.scopeRequired"
    ));
    assert!(!refusal.to_string().contains("rust-private-fixture-message"));
    assert!(matches!(
        provider.extract(Document { data: b"rust-malformed", password: None }, default).await,
        Err(DocumentTextError::Service { status: 502, key: Some(key) }) if key == "hostedServices.error.upstreamFailed"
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

async fn stub() -> (String, tokio::task::JoinHandle<()>) {
    let inbound = Router::new().route("/api/v1/services/pdf/to-text", post(reply));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/api/v1/services/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, inbound).await.unwrap() });
    (endpoint, server)
}

async fn reply(headers: HeaderMap, Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
    use base64::{Engine, engine::general_purpose::STANDARD};
    assert!(
        headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| value == "Bearer rust-document-fixture")
    );
    let decoded = STANDARD.decode(body["pdf"].as_str().unwrap()).unwrap();
    match decoded.as_slice() {
        b"rust-403" => (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "rust-private-fixture-message",
                "errorKey": "broker.error.scopeRequired",
            })),
        ),
        b"rust-malformed" => (
            StatusCode::OK,
            Json(json!({
                "text": "rust fixture", "pages": [], "pageCount": 2, "pagesOmitted": 0, "truncated": false,
            })),
        ),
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
            )
        }
        _ => (StatusCode::BAD_REQUEST, Json(json!({}))),
    }
}
