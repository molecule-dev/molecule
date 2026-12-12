use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::ai_image_generation::{Generate, ImageError, ImageProvider, ResponseFormat};
use molecule_api::http::HttpError;
use molecule_api::secrets::SecretValue;
use molecule_api_image_generation::{Molecule, MoleculeConfig};
use serde_json::{Value, json};
use tokio::net::TcpListener;

async fn generate(
    State(calls): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    calls.fetch_add(1, Ordering::SeqCst);
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-molecule-project"
    );
    let prompt = body["prompt"].as_str().unwrap();
    if prompt == "rust-refused" {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"fixture","errorKey":"hostedServices.error.contentFlagged"})),
        )
            .into_response();
    }
    if prompt == "rust-gateway-error" {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"errorKey":"arbitrary untrusted response detail"})),
        )
            .into_response();
    }
    assert_eq!(
        body,
        json!({"prompt":"rust-hosted-generate","model":"gpt-image-1.5","size":"1536x1024","quality":"low","n":1})
    );
    Json(json!({"model":"gpt-image-1.5","images":[{"base64":"cnVzdC1pbWFnZQ==","revisedPrompt":"rust-revised","seed":3,"url":"https://images.example.test/rust-source","mimeType":"discard"}]})).into_response()
}

#[tokio::test]
async fn hosted_image_generation_preserves_service_limits_keys_and_portable_fields() {
    let calls = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/services/image-generation/generate", post(generate))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let services_url = format!("http://{}/services/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let key = SecretValue::new("rust-molecule-project");
    let provider = Molecule::new(
        Some(&key),
        MoleculeConfig {
            services_url: services_url.clone(),
            ..MoleculeConfig::default()
        },
    )
    .unwrap();
    let absent = Molecule::new(
        None,
        MoleculeConfig {
            services_url,
            ..MoleculeConfig::default()
        },
    )
    .unwrap();
    assert!(matches!(
        Molecule::new(
            Some(&key),
            MoleculeConfig {
                services_url: "http://public.example/services".to_owned(),
                ..MoleculeConfig::default()
            }
        ),
        Err(HttpError::InvalidConfiguration)
    ));
    let input = Generate {
        prompt: "rust-hosted-generate",
        model: Some("gpt-image-1.5"),
        count: Some(1),
        size: Some("1536x1024"),
        quality: Some("low"),
        style: Some("unused"),
        response_format: Some(ResponseFormat::Url),
    };
    let result = provider.generate(input).await.unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({"model":"gpt-image-1.5","images":[{"base64":"cnVzdC1pbWFnZQ==","revisedPrompt":"rust-revised","seed":3}]})
    );
    for (prompt, expected_status, expected_key) in [
        (
            "rust-refused",
            400,
            Some("hostedServices.error.contentFlagged"),
        ),
        ("rust-gateway-error", 503, None),
    ] {
        let error = provider
            .generate(Generate {
                prompt,
                ..Generate::default()
            })
            .await
            .err()
            .unwrap();
        assert_eq!(
            (error.http, error.error_key.as_deref()),
            (HttpError::Rejected(expected_status), expected_key)
        );
    }
    let long = "𐍈".repeat(1001);
    let error = provider
        .generate(Generate {
            prompt: &long,
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(
        error,
        ImageError {
            http: HttpError::Rejected(413),
            error_key: Some("hostedServices.error.inputTooLarge".to_owned())
        }
    );
    for options in [
        Generate {
            prompt: "rust-rejected-count",
            count: Some(5),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-rejected-quality",
            quality: Some("auto"),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-rejected-size",
            size: Some("640x640"),
            ..Generate::default()
        },
    ] {
        assert!(matches!(
            provider.generate(options).await,
            Err(ImageError {
                http: HttpError::Rejected(400),
                ..
            })
        ));
    }
    assert!(matches!(
        absent
            .generate(Generate {
                prompt: "rust-missing-key",
                ..Generate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::Rejected(401),
            ..
        })
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    task.abort();
}
