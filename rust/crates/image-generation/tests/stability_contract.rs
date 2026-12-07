use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::{Multipart, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::ai_image_generation::ImageError;
use molecule_api::ai_image_generation::{
    DetailedGenerate, ImageInput, ImageProvider, OutputFormat, Transform, Upscale,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::SecretValue;
use molecule_api_image_generation::{Stability, StabilityConfig};
use serde_json::json;
use tokio::net::TcpListener;

const DATA: &[u8] = b"rust-image-data";

#[derive(Default)]
struct Calls {
    sd3: AtomicUsize,
    core: AtomicUsize,
    transform: AtomicUsize,
    upscale: AtomicUsize,
}

async fn read(headers: HeaderMap, mut form: Multipart) -> BTreeMap<String, String> {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-stability-fixture"
    );
    assert_eq!(headers[header::ACCEPT], "application/json");
    let mut fields = BTreeMap::new();
    while let Some(part) = form.next_field().await.unwrap() {
        let name = part.name().unwrap().to_owned();
        if name == "image" {
            assert_eq!(part.file_name(), Some("image.png"));
            assert_eq!(part.bytes().await.unwrap().as_ref(), DATA);
            fields.insert(name, "rust-file-present".to_owned());
        } else {
            fields.insert(name, part.text().await.unwrap());
        }
    }
    fields
}

async fn generate(
    State(calls): State<Arc<Calls>>,
    Path(model): Path<String>,
    headers: HeaderMap,
    form: Multipart,
) -> Response {
    let fields = read(headers, form).await;
    if fields.contains_key("mode") {
        calls.transform.fetch_add(1, Ordering::SeqCst);
        assert_eq!(fields["mode"], "image-to-image");
        assert_eq!(fields["strength"], "0.25");
        assert_eq!(fields["prompt"], "rust-transform");
        assert_eq!(fields["model"], "sd3.5-large");
        assert_eq!(fields["image"], "rust-file-present");
        return (
            [
                (header::CONTENT_TYPE, "image/webp"),
                ("x-seed".parse().unwrap(), "7"),
            ],
            DATA,
        )
            .into_response();
    }
    if model == "core" {
        let attempt = calls.core.fetch_add(1, Ordering::SeqCst);
        assert_eq!(fields["aspect_ratio"], "16:9");
        assert_eq!(fields["style_preset"], "photographic");
        assert!(!fields.contains_key("model") && !fields.contains_key("width"));
        if attempt == 0 {
            return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "0")]).into_response();
        }
    } else {
        let prior = calls.sd3.fetch_add(1, Ordering::SeqCst);
        assert_eq!(model, "sd3");
        assert_eq!(fields["model"], "sd3.5-large");
        assert_eq!(fields["seed"], (10 + prior).to_string());
        assert_eq!(fields["width"], "1024");
        assert_eq!(fields["steps"], "20");
        assert_eq!(fields["negative_prompt"], "rust-excluded");
        assert!(!fields.contains_key("style_preset"));
    }
    Json(json!({"image":"cnVzdC1pbWFnZS1kYXRh","seed":42})).into_response()
}

async fn upscale(
    State(calls): State<Arc<Calls>>,
    headers: HeaderMap,
    form: Multipart,
) -> impl IntoResponse {
    calls.upscale.fetch_add(1, Ordering::SeqCst);
    let fields = read(headers, form).await;
    assert_eq!(fields["prompt"], "rust-upscale");
    assert_eq!(fields["width"], "2048");
    assert_eq!(fields["height"], "1024");
    assert_eq!(fields["output_format"], "jpeg");
    assert_eq!(fields["image"], "rust-file-present");
    Json(json!({"image":"cnVzdC1pbWFnZS1kYXRh","seed":20}))
}

#[tokio::test]
async fn stability_posts_model_specific_multipart_and_reads_json_and_binary_images() {
    let calls = Arc::new(Calls::default());
    let router = Router::new()
        .route("/v2beta/stable-image/generate/{model}", post(generate))
        .route("/v2beta/stable-image/upscale/conservative", post(upscale))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let provider = Stability::new(
        &SecretValue::new("rust-stability-fixture"),
        StabilityConfig {
            base_url,
            ..StabilityConfig::default()
        },
    )
    .unwrap();
    let samples = provider
        .generate_detailed(DetailedGenerate {
            prompt: "rust-sd3",
            negative_prompt: Some("rust-excluded"),
            width: Some(1024),
            seed: Some(10),
            steps: Some(20),
            count: Some(2),
            style_preset: Some("ignored-on-sd3"),
            ..DetailedGenerate::default()
        })
        .await
        .unwrap();
    assert_eq!(samples.images.len(), 2);
    assert_eq!(samples.images[0].data.as_deref(), Some(DATA));
    assert_eq!(samples.images[1].seed, Some(42));
    let core = provider
        .generate_detailed(DetailedGenerate {
            prompt: "rust-core",
            model: Some("core"),
            width: Some(1600),
            height: Some(900),
            style_preset: Some("photographic"),
            ..DetailedGenerate::default()
        })
        .await
        .unwrap();
    assert_eq!(core.model, "core");
    let transformed = provider
        .transform(Transform {
            image: ImageInput::Bytes(DATA),
            strength: Some(0.25),
            generation: DetailedGenerate {
                prompt: "rust-transform",
                output_format: Some(OutputFormat::Webp),
                ..DetailedGenerate::default()
            },
        })
        .await
        .unwrap();
    assert_eq!(transformed.images[0].seed, Some(7));
    assert_eq!(
        transformed.images[0].mime_type.as_deref(),
        Some("image/webp")
    );
    assert!(transformed.images[0].base64.is_none());
    let upscaled = provider
        .upscale(Upscale {
            image: ImageInput::Base64("cnVzdC1pbWFnZS1kYXRh"),
            width: Some(2048),
            height: Some(1024),
            factor: None,
            prompt: Some("rust-upscale"),
            output_format: Some(OutputFormat::Jpeg),
        })
        .await
        .unwrap();
    assert_eq!(upscaled.model, "upscale-conservative");
    assert_eq!(upscaled.images[0].mime_type.as_deref(), Some("image/jpeg"));
    assert!(matches!(
        provider
            .transform(Transform {
                image: ImageInput::Bytes(DATA),
                strength: Some(10.0),
                generation: DetailedGenerate {
                    prompt: "rust-out-of-range",
                    ..DetailedGenerate::default()
                }
            })
            .await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    assert_eq!(calls.sd3.load(Ordering::SeqCst), 2);
    assert_eq!(calls.core.load(Ordering::SeqCst), 2);
    assert_eq!(calls.transform.load(Ordering::SeqCst), 1);
    assert_eq!(calls.upscale.load(Ordering::SeqCst), 1);
    task.abort();
}
