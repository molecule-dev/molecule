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
use molecule_api::secrets::SecretValue;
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
        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
    }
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
