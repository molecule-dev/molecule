use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::{Multipart, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use molecule_api::ai_image_generation::ImageError;
use molecule_api::ai_image_generation::{
    Edit, Generate, IMAGE_GENERATION, ImageInput, ImageProvider, ResponseFormat,
};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_image_generation::{OpenAi, OpenAiConfig};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const PNG_SIGNATURE: &[u8] = b"\x89PNG\x0d\x0a\x1a\x0a";

async fn generate(
    State(attempts): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-image-fixture");
    let prompt = body["prompt"].as_str().unwrap();
    assert!(prompt.starts_with("rust-"));
    if prompt == "rust-retry" && attempts.fetch_add(1, Ordering::SeqCst) == 0 {
        return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "0")]).into_response();
    }
    let model = body["model"].as_str().unwrap();
    assert!(body.get("style").is_none());
    if model.starts_with("gpt-image") {
        assert_eq!(body["output_format"], "png");
        assert!(body.get("response_format").is_none());
        assert_eq!(body["size"], "1536x1024");
        assert_eq!(body["quality"], "low");
        return Json(json!({"data":[{"b64_json":STANDARD.encode(PNG_SIGNATURE),"revised_prompt":"rust-revised"}]})).into_response();
    }
    assert_eq!(model, "dall-e-3");
    assert_eq!(body["size"], "1024x1792");
    assert_eq!(body["response_format"], "b64_json");
    assert!(body.get("output_format").is_none());
    assert!(body.get("quality").is_none());
    Json(json!({"data":[{"url":"https://images.example.test/rust-image"}]})).into_response()
}

async fn edit(headers: HeaderMap, mut parts: Multipart) -> Json<Value> {
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-image-fixture");
    let mut fields = BTreeMap::new();
    while let Some(part) = parts.next_field().await.unwrap() {
        let name = part.name().unwrap().to_owned();
        if matches!(name.as_str(), "image" | "mask") {
            assert_eq!(part.file_name().unwrap(), format!("{name}.png"));
            assert_eq!(part.content_type(), Some("image/png"));
            assert_eq!(part.bytes().await.unwrap().as_ref(), PNG_SIGNATURE);
        } else {
            fields.insert(name, part.text().await.unwrap());
        }
    }
    assert_eq!(
        fields,
        BTreeMap::from([
            ("model".to_owned(), "gpt-image-1".to_owned()),
            ("n".to_owned(), "2".to_owned()),
            ("prompt".to_owned(), "rust-edit".to_owned()),
            ("size".to_owned(), "1024x1024".to_owned()),
        ])
    );
    Json(json!({"data":[{"b64_json":STANDARD.encode(PNG_SIGNATURE)}]}))
}

#[tokio::test]
async fn openai_images_normalizes_model_options_retries_and_posts_multipart_edits() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let routes = Router::new()
        .route("/v1/images/generations", post(generate))
        .route("/v1/images/edits", post(edit))
        .with_state(attempts.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let registry = Registry::default();
    assert!(registry.get(IMAGE_GENERATION).is_none());
    registry.bond(
        IMAGE_GENERATION,
        Arc::new(
            OpenAi::new(
                &SecretValue::new("rust-image-fixture"),
                OpenAiConfig {
                    base_url,
                    ..OpenAiConfig::default()
                },
            )
            .unwrap(),
        ),
    );
    let provider = registry.require(IMAGE_GENERATION).unwrap();
    assert!(provider.capabilities().edit);
    assert!(!provider.capabilities().upscale);
    let generated = provider
        .generate(Generate {
            prompt: "rust-retry",
            size: Some("1792x1024"),
            quality: Some("low"),
            style: Some("vivid"),
            response_format: Some(ResponseFormat::Url),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert_eq!(generated.model, "gpt-image-1");
    assert_eq!(
        generated.images[0].revised_prompt.as_deref(),
        Some("rust-revised")
    );
    assert_eq!(
        STANDARD
            .decode(generated.images[0].base64.as_deref().unwrap())
            .unwrap(),
        PNG_SIGNATURE
    );
    let classic = provider
        .generate(Generate {
            prompt: "rust-classic",
            model: Some("dall-e-3"),
            size: Some("512x800"),
            response_format: Some(ResponseFormat::Base64),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(
        classic.images[0].url.as_deref(),
        Some("https://images.example.test/rust-image")
    );
    let encoded = STANDARD.encode(PNG_SIGNATURE);
    let edited = provider
        .edit(Edit {
            image: ImageInput::Bytes(PNG_SIGNATURE),
            images: &[],
            prompt: "rust-edit",
            mask: Some(ImageInput::Base64(&encoded)),
            model: None,
            count: Some(2),
            size: Some("1024x1024"),
            response_format: None,
        })
        .await
        .unwrap();
    assert_eq!(edited.images.len(), 1);
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "  ",
                ..Generate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    let definitions = Definitions::default();
    OpenAi::register_secrets(&definitions);
    assert!(definitions.get("OPENAI_API_KEY").unwrap().required);
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured OpenAI API credentials and image generation access"]
async fn openai_live_renders_one_synthetic_image() {
    let value = std::env::var("OPENAI_API_KEY").expect("OpenAI image credential not configured");
    let provider = OpenAi::new(&SecretValue::new(value), OpenAiConfig::default())
        .expect("OpenAI image endpoint configuration is invalid");
    let result=provider.generate(Generate {
        prompt:"rust-live fixture. A simple solid green circle centered on a plain white background. No text.",
        model: Some("gpt-image-2"),
        count:Some(1),size:Some("1024x1024"),quality:Some("low"),response_format:Some(ResponseFormat::Base64),..Generate::default()
    }).await.expect("OpenAI image generation failed");
    assert_eq!(result.images.len(), 1);
    let encoded = result.images[0]
        .base64
        .as_deref()
        .expect("generated image must have inline bytes");
    let data = STANDARD
        .decode(encoded)
        .expect("inline image encoding invalid");
    assert!(data.starts_with(PNG_SIGNATURE) && data.len() > PNG_SIGNATURE.len());
}
