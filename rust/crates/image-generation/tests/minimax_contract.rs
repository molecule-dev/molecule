use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::ai_image_generation::ImageError;
use molecule_api::ai_image_generation::{
    Edit, Generate, ImageInput, ImageProvider, ResponseFormat,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_image_generation::{
    MINIMAX_MAX_REFERENCES, MINIMAX_MODELS, MiniMax, MiniMaxConfig,
};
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
        "Bearer rust-minimax-image-fixture"
    );
    assert_eq!(body["disable_prompt_enhanced"], true);
    assert!(body.get("style").is_none());
    assert!(body.get("quality").is_none());
    assert!(body.get("size").is_none());
    let prompt = body["prompt"].as_str().unwrap();
    match prompt {
        "rust-partial-images" => {
            assert_eq!(body["model"], MINIMAX_MODELS[1]);
            assert_eq!(body["n"], 2);
            assert_eq!(body["response_format"], "b64_json");
            Json(json!({"data":[{"error":{"code":"fixture-only"}},{"b64_json":"cmVzdWx0","revised_prompt":"rust-revised"}]})).into_response()
        }
        "rust-all-failed" => Json(json!({"data":[{"error":{"code":101}}]})).into_response(),
        "rust-no-retry" => {
            (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "0")]).into_response()
        }
        "rust-error-category" => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":{"type":"invalid_request_error","message":"rust fixture detail"}})),
        )
            .into_response(),
        "rust-unrecognized-code" => (
            StatusCode::FORBIDDEN,
            Json(json!({"error":{"code":"rust fixture detail"}})),
        )
            .into_response(),
        "rust-oversized-error" => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error":{"code":42,"message":"z".repeat(8192)}})),
        )
            .into_response(),
        "rust-invalid-reply" => "rust synthetic non-JSON body".into_response(),
        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
    }
}

#[tokio::test]
#[ignore = "requires the pinned published MiniMax image provider"]
async fn minimax_images_match_published_requests_and_failure_statuses() {
    let module = std::env::var_os("MOLECULE_TEST_MINIMAX_IMAGE_JS_MODULE")
        .expect("set the published MiniMax image provider entry point");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/minimax-reference.mjs");
    let calls = Arc::new(AtomicUsize::new(0));
    let routes = Router::new()
        .route("/v1/images/generations", post(generate))
        .route("/v1/images/edits", post(edit))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let base_url = base_url.clone();
        move || {
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .arg(fixture)
                .arg(module)
                .arg(base_url)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published MiniMax image fixture failed"
    );
    let expected: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 6);
    let definitions = Definitions::default();
    MiniMax::register_secrets(&definitions);
    let expected_secrets = expected["secrets"].as_array().unwrap();
    assert_eq!(expected_secrets.len(), 3);
    for secret in expected_secrets {
        let definition = definitions.get(secret["key"].as_str().unwrap()).unwrap();
        assert_eq!(secret["description"], definition.description);
        assert_eq!(secret["required"], definition.required);
        assert_eq!(secret["helpUrl"], json!(definition.help_url));
        assert_eq!(secret["example"], json!(definition.example));
    }
    let provider = MiniMax::new(
        &SecretValue::new("rust-minimax-image-fixture"),
        MiniMaxConfig {
            base_url,
            disable_prompt_enhancement: true,
            ..MiniMaxConfig::default()
        },
    )
    .unwrap();
    let generated = provider
        .generate(Generate {
            prompt: "rust-partial-images",
            model: Some(MINIMAX_MODELS[1]),
            count: Some(2),
            size: Some("auto"),
            quality: Some("low"),
            style: Some("creative"),
            response_format: Some(ResponseFormat::Base64),
        })
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(generated).unwrap(),
        expected["generated"]
    );
    let edited = provider
        .edit(Edit {
            image: ImageInput::Bytes(&[0xff, 0xd8, 0xff, 0]),
            images: &[
                ImageInput::Uri("https://images.example.test/rust-reference.jpg"),
                ImageInput::Uri("mm_file://rust-reference"),
            ],
            prompt: "rust-edit",
            mask: None,
            model: None,
            count: None,
            size: Some(" 1200x700 "),
            response_format: None,
        })
        .await
        .unwrap();
    assert_eq!(serde_json::to_value(edited).unwrap(), expected["edited"]);
    for (index, prompt) in [
        "rust-all-failed",
        "rust-no-retry",
        "rust-error-category",
        "rust-invalid-reply",
    ]
    .into_iter()
    .enumerate()
    {
        let result = provider
            .generate_with_diagnostics(Generate {
                prompt,
                ..Generate::default()
            })
            .await;
        let Err(error) = result else {
            panic!("MiniMax did not return the normalized failure status");
        };
        let HttpError::Rejected(status) = error.http else {
            panic!("MiniMax did not retain the upstream HTTP status");
        };
        assert_eq!(
            expected["failures"][index],
            json!({"status":status,"code":error.code()})
        );
        assert!(!format!("{error:?} {error}").contains("rust fixture detail"));
    }
    for prompt in ["rust-unrecognized-code", "rust-oversized-error"] {
        let result = provider
            .generate_with_diagnostics(Generate {
                prompt,
                ..Generate::default()
            })
            .await;
        let Err(error) = result else {
            panic!("MiniMax returned a success for a rejected request");
        };
        assert!(matches!(error.http, HttpError::Rejected(403 | 502)));
        assert!(error.code().is_none());
    }
    assert_eq!(calls.load(Ordering::SeqCst), 14);
    server.abort();
}

async fn edit(
    State(calls): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Json<Value> {
    calls.fetch_add(1, Ordering::SeqCst);
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-minimax-image-fixture"
    );
    assert_eq!(body["model"], MINIMAX_MODELS[0]);
    assert_eq!(body["size"], "1200x700");
    assert_eq!(body["n"], 1);
    assert!(body.get("response_format").is_none());
    assert_eq!(
        body["images"],
        json!([
            {"image_url":"data:image/jpeg;base64,/9j/AA=="},
            {"image_url":"https://images.example.test/rust-reference.jpg"},
            {"image_url":"mm_file://rust-reference"},
        ])
    );
    Json(json!({"data":[{"url":"https://images.example.test/rust-output"}]}))
}

#[tokio::test]
async fn minimax_images_preserves_reference_order_filters_failures_and_never_retries() {
    let calls = Arc::new(AtomicUsize::new(0));
    let routes = Router::new()
        .route("/v1/images/generations", post(generate))
        .route("/v1/images/edits", post(edit))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let provider = MiniMax::new(
        &SecretValue::new("rust-minimax-image-fixture"),
        MiniMaxConfig {
            base_url,
            disable_prompt_enhancement: true,
            ..MiniMaxConfig::default()
        },
    )
    .unwrap();
    let result = provider
        .generate(Generate {
            prompt: "rust-partial-images",
            model: Some(MINIMAX_MODELS[1]),
            count: Some(2),
            size: Some("auto"),
            quality: Some("low"),
            style: Some("creative"),
            response_format: Some(ResponseFormat::Base64),
        })
        .await
        .unwrap();
    assert_eq!(result.images.len(), 1);
    assert_eq!(
        result.images[0].revised_prompt.as_deref(),
        Some("rust-revised")
    );
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-all-failed",
                ..Generate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::Rejected(502),
            ..
        })
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-no-retry",
                ..Generate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::Rejected(429),
            ..
        })
    ));
    let input = ImageInput::Bytes(&[0xff, 0xd8, 0xff, 0]);
    let refs = [
        ImageInput::Uri("https://images.example.test/rust-reference.jpg"),
        ImageInput::Uri("mm_file://rust-reference"),
    ];
    let options = |image, images, mask| Edit {
        image,
        images,
        prompt: "rust-edit",
        mask,
        model: None,
        count: None,
        size: Some(" 1200x700 "),
        response_format: None,
    };
    let result = provider.edit(options(input, &refs, None)).await.unwrap();
    assert_eq!(
        result.images[0].url.as_deref(),
        Some("https://images.example.test/rust-output")
    );
    assert!(matches!(
        provider.edit(options(input, &refs, Some(input))).await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    assert!(matches!(
        provider
            .edit(options(
                ImageInput::Uri("http://127.0.0.1/rust-private"),
                &refs,
                None
            ))
            .await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    let too_many = [input; MINIMAX_MAX_REFERENCES];
    assert!(matches!(
        provider.edit(options(input, &too_many, None)).await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-invalid-count",
                count: Some(11),
                ..Generate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured MiniMax API credentials and H3-Image access"]
async fn minimax_live_renders_one_synthetic_image() {
    let value = std::env::var("MINIMAX_API_KEY").expect("MiniMax image credential not configured");
    let provider = MiniMax::new(&SecretValue::new(value), MiniMaxConfig::default())
        .expect("MiniMax image endpoint configuration is invalid");
    let result=provider.generate(Generate {prompt:"rust-live fixture. A simple orange square centered on a plain white background. No text.",model:Some(MINIMAX_MODELS[1]),count:Some(1),response_format:Some(ResponseFormat::Base64),..Generate::default()}).await.expect("MiniMax image generation failed");
    verify_one_image(&result);
}

#[tokio::test]
#[ignore = "requires configured MiniMax API credentials and H3-Image edit access"]
async fn minimax_live_edits_a_synthetic_image() {
    let value = std::env::var("MINIMAX_API_KEY").expect("MiniMax image credential not configured");
    let provider = MiniMax::new(&SecretValue::new(value), MiniMaxConfig::default())
        .expect("MiniMax image endpoint configuration is invalid");
    let result = provider
        .edit(Edit {
            image: ImageInput::Bytes(include_bytes!("rust-minimax-reference.png")),
            images: &[],
            prompt: "rust-live fixture. Recolor the square blue and keep the plain white background. No text.",
            mask: None,
            model: Some(MINIMAX_MODELS[1]),
            count: Some(1),
            size: None,
            response_format: Some(ResponseFormat::Base64),
        })
        .await
        .expect("MiniMax image editing failed");
    verify_one_image(&result);
}

fn verify_one_image(result: &molecule_api::ai_image_generation::GenerationResult) {
    assert_eq!(result.images.len(), 1);
    let encoded = result.images[0]
        .base64
        .as_deref()
        .expect("generated image must have inline bytes");
    let data = STANDARD
        .decode(encoded)
        .expect("inline image encoding invalid");
    assert!(
        data.len() > 16
            && (data.starts_with(b"\x89PNG")
                || data.starts_with(&[0xff, 0xd8, 0xff])
                || data.get(8..12) == Some(b"WEBP"))
    );
}
