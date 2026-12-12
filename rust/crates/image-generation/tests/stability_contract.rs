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
    DetailedGenerate, Generate, ImageInput, ImageProvider, OutputFormat, Transform, Upscale,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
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

#[tokio::test]
async fn stability_registers_secrets_routes_ultra_and_enforces_retry_bounds() {
    let definitions = Definitions::default();
    Stability::register_secrets(&definitions);
    let definition = definitions
        .get("STABILITY_API_KEY")
        .expect("STABILITY_API_KEY must be registered");
    assert!(definition.required);
    assert_eq!(
        definition.description,
        "Stability AI API key — Create an API key under Account → API keys on the Stability platform."
    );
    assert_eq!(
        definition.help_url.as_deref(),
        Some("https://platform.stability.ai/account/keys")
    );
    assert_eq!(definition.example.as_deref(), Some("sk-..."));

    assert!(Stability::new(&SecretValue::new(""), StabilityConfig::default()).is_err());
    assert!(
        Stability::new(
            &SecretValue::new("key"),
            StabilityConfig {
                base_url: "http://api.stability.ai".to_owned(),
                ..StabilityConfig::default()
            }
        )
        .is_err()
    );

    #[derive(Default)]
    struct Counts {
        ultra: AtomicUsize,
        non_retryable: AtomicUsize,
        exhaust: AtomicUsize,
    }
    let counts = Arc::new(Counts::default());
    let router = Router::new()
        .route(
            "/v2beta/stable-image/generate/{model}",
            post(
                |State(counts): State<Arc<Counts>>,
                 Path(model): Path<String>,
                 headers: HeaderMap,
                 form: Multipart| async move {
                    let fields = read(headers, form).await;
                    match fields["prompt"].as_str() {
                        "ultra-prompt" => {
                            counts.ultra.fetch_add(1, Ordering::SeqCst);
                            assert_eq!(model, "ultra");
                            assert_eq!(fields["aspect_ratio"], "21:9");
                            assert_eq!(fields["cfg_scale"], "7.5");
                            assert_eq!(fields["style_preset"], "cinematic");
                            assert!(!fields.contains_key("model"));
                            assert!(!fields.contains_key("steps"));
                            Json(json!({"image": "cnVzdC1pbWFnZS1kYXRh", "seed": 99}))
                                .into_response()
                        }
                        "generate-size" => {
                            counts.ultra.fetch_add(1, Ordering::SeqCst);
                            assert_eq!(model, "ultra");
                            assert_eq!(fields["aspect_ratio"], "21:9");
                            assert_eq!(fields["style_preset"], "cinematic");
                            Json(json!({"image": "cnVzdC1pbWFnZS1kYXRh", "seed": 100}))
                                .into_response()
                        }
                        "bad-400" => {
                            counts.non_retryable.fetch_add(1, Ordering::SeqCst);
                            (
                                StatusCode::BAD_REQUEST,
                                Json(json!({"message": "bad prompt"})),
                            )
                                .into_response()
                        }
                        "exhaust-503" => {
                            counts.exhaust.fetch_add(1, Ordering::SeqCst);
                            (
                                StatusCode::SERVICE_UNAVAILABLE,
                                [(header::RETRY_AFTER, "0")],
                            )
                                .into_response()
                        }
                        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
                    }
                },
            ),
        )
        .with_state(counts.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let provider = Stability::new(
        &SecretValue::new("rust-stability-fixture"),
        StabilityConfig {
            base_url,
            max_retries: 2,
            ..StabilityConfig::default()
        },
    )
    .unwrap();
    assert_eq!(provider.name(), "stability");
    assert!(provider.capabilities().detailed_generate);
    assert!(provider.capabilities().transform);
    assert!(provider.capabilities().upscale);

    // Ultra model uses /generate/ultra, explicit aspect_ratio overrides width/height, sends cfg_scale + style_preset.
    let ultra = provider
        .generate_detailed(DetailedGenerate {
            prompt: "ultra-prompt",
            model: Some("ultra"),
            width: Some(1024),
            height: Some(1024),
            aspect_ratio: Some("21:9"),
            guidance_scale: Some(7.5),
            steps: Some(30),
            style_preset: Some("cinematic"),
            ..DetailedGenerate::default()
        })
        .await
        .unwrap();
    assert_eq!(ultra.model, "ultra");
    assert_eq!(ultra.images[0].seed, Some(99));
    assert_eq!(counts.ultra.load(Ordering::SeqCst), 1);

    // High-level Generate maps size to dimensions and delegates to generate_detailed.
    let via_generate = provider
        .generate(Generate {
            prompt: "generate-size",
            model: Some("ultra"),
            size: Some("2100x900"),
            style: Some("cinematic"),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(via_generate.model, "ultra");
    assert_eq!(via_generate.images[0].seed, Some(100));
    assert_eq!(counts.ultra.load(Ordering::SeqCst), 2);

    let bad = provider
        .generate(Generate {
            prompt: "bad-400",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(bad.http, HttpError::Rejected(400));
    assert_eq!(counts.non_retryable.load(Ordering::SeqCst), 1);

    let exhausted = provider
        .generate(Generate {
            prompt: "exhaust-503",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(exhausted.http, HttpError::Rejected(503));
    assert_eq!(counts.exhaust.load(Ordering::SeqCst), 3);

    server.abort();
}
