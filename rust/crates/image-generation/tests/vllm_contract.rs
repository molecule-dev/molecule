use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::{Multipart, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use molecule_api::ai_image_generation::{
    DetailedGenerate, Edit, Generate, ImageError, ImageInput, ImageProvider, OutputFormat,
    Transform,
};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_image_generation::vllm_omni::{
    MINIMAX_H3_IMAGE_MAX_REFERENCE_IMAGES, MINIMAX_H3_IMAGE_MODEL,
    QWEN_IMAGE_2_1_MAX_REFERENCE_IMAGES, QWEN_IMAGE_2_1_MODEL, VllmConfig, VllmOmni,
    is_minimax_h3_image, is_qwen_image_21, nearest_minimax_h3_image_size,
    nearest_qwen_image_21_size, transparent_prompt,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

const PNG: &[u8] = b"\x89PNG\x0d\x0a\x1a\x0a";
const JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0];

async fn generate(
    State(calls): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    calls.fetch_add(1, Ordering::SeqCst);
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-vllm-fixture");
    let prompt = body["prompt"].as_str().unwrap();
    if prompt == "rust-server-starting" {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    assert_eq!(body["response_format"], "b64_json");
    if prompt == "rust-h3" {
        assert_eq!(body["model"], MINIMAX_H3_IMAGE_MODEL);
        assert_eq!(body["size"], "4096x4096");
        assert_eq!(body["seed"], 61);
        for field in ["negative_prompt", "num_inference_steps", "true_cfg_scale"] {
            assert!(body.get(field).is_none());
        }
    } else {
        assert_eq!(body["model"], QWEN_IMAGE_2_1_MODEL);
        assert_eq!(body["size"], "2752x1536");
        assert_eq!(body["negative_prompt"], "rust-negative");
        assert_eq!(body["num_inference_steps"], 12);
        assert_eq!(body["true_cfg_scale"], 1.5);
    }
    Json(json!({"data":[{"b64_json":"cmVzdWx0","revised_prompt":"rust-revised"}]})).into_response()
}

async fn edit(
    State(calls): State<Arc<AtomicUsize>>,
    headers: HeaderMap,
    mut parts: Multipart,
) -> Json<Value> {
    calls.fetch_add(1, Ordering::SeqCst);
    assert_eq!(headers[header::AUTHORIZATION], "Bearer rust-vllm-fixture");
    let mut fields = BTreeMap::new();
    let mut uploaded = Vec::new();
    while let Some(part) = parts.next_field().await.unwrap() {
        let name = part.name().unwrap().to_owned();
        if let Some(filename) = part.file_name() {
            let filename = filename.to_owned();
            let kind = part.content_type().unwrap().to_owned();
            uploaded.push((name, filename, kind, part.bytes().await.unwrap().to_vec()));
        } else {
            fields.insert(name, part.text().await.unwrap());
        }
    }
    assert_eq!(fields["model"], QWEN_IMAGE_2_1_MODEL);
    assert_eq!(fields["response_format"], "b64_json");
    if fields["prompt"] == "rust-multi-reference" {
        assert_eq!(fields["size"], "2048x2048");
        assert_eq!(
            uploaded
                .iter()
                .map(|(field, name, mime, _)| (field.as_str(), name.as_str(), mime.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("image", "image-0.png", "image/png"),
                ("image", "image-1.jpg", "image/jpeg"),
                ("mask_image", "mask.png", "image/png"),
            ]
        );
        assert_eq!(uploaded[1].3, JPEG);
    } else {
        assert_eq!(fields["prompt"], "rust-transform");
        assert_eq!(fields["output_format"], "webp");
        assert_eq!(fields["guidance_scale"], "1.5");
        assert_eq!(fields["seed"], "45");
        assert!(!fields.contains_key("strength"));
        assert_eq!(uploaded[0].1, "image.jpg");
    }
    Json(json!({"data":[{"b64_json":"cmVzdWx0"}]}))
}

#[tokio::test]
async fn vllm_omni_uses_native_model_sizes_and_diffusion_payloads() {
    let calls = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route("/v1/images/generations", post(generate))
        .route("/v1/images/edits", post(edit))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/v1/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let provider = VllmOmni::new(
        Some(&SecretValue::new("rust-vllm-fixture")),
        VllmConfig::new(url),
    )
    .unwrap();
    assert_eq!(nearest_qwen_image_21_size("1920x1080"), "2752x1536");
    assert_eq!(nearest_minimax_h3_image_size("1920x1080"), "5472x3072");
    assert_eq!(nearest_minimax_h3_image_size("auto"), "auto");
    assert!(transparent_prompt(" rust-fixture... ").contains("rust-fixture. The image"));
    let h3 = provider
        .generate_detailed(DetailedGenerate {
            prompt: "rust-h3",
            model: Some(MINIMAX_H3_IMAGE_MODEL),
            seed: Some(61),
            steps: Some(6),
            guidance_scale: Some(1.0),
            ..DetailedGenerate::default()
        })
        .await
        .unwrap();
    assert_eq!(h3.images[0].seed, Some(61));
    assert_eq!(h3.images[0].mime_type.as_deref(), Some("image/png"));
    let qwen = provider
        .generate_detailed(DetailedGenerate {
            prompt: "rust-qwen",
            width: Some(1920),
            height: Some(1080),
            negative_prompt: Some("rust-negative"),
            steps: Some(12),
            guidance_scale: Some(1.5),
            ..DetailedGenerate::default()
        })
        .await
        .unwrap();
    assert_eq!(
        qwen.images[0].revised_prompt.as_deref(),
        Some("rust-revised")
    );
    let refs = [ImageInput::Uri("data:image/jpeg;base64,/9j/AA==")];
    let png = ImageInput::Bytes(PNG);
    let edit_params = |model, mask| Edit {
        image: png,
        images: &refs,
        prompt: "rust-multi-reference",
        mask,
        model,
        count: Some(2),
        size: Some("1024x1024"),
        response_format: None,
    };
    let result = provider.edit(edit_params(None, Some(png))).await.unwrap();
    assert_eq!(result.images.len(), 1);
    assert!(matches!(
        provider
            .edit(edit_params(Some(MINIMAX_H3_IMAGE_MODEL), Some(png)))
            .await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    let transformed = provider
        .transform(Transform {
            image: ImageInput::Bytes(JPEG),
            strength: Some(0.1),
            generation: DetailedGenerate {
                prompt: "rust-transform",
                aspect_ratio: Some("3:2"),
                output_format: Some(OutputFormat::Webp),
                guidance_scale: Some(1.5),
                seed: Some(45),
                ..DetailedGenerate::default()
            },
        })
        .await
        .unwrap();
    assert_eq!(
        transformed.images[0].mime_type.as_deref(),
        Some("image/webp")
    );
    assert_eq!(transformed.images[0].seed, Some(45));
    assert!(matches!(
        provider
            .generate_detailed(DetailedGenerate {
                prompt: "rust-bad-controls",
                model: Some(MINIMAX_H3_IMAGE_MODEL),
                negative_prompt: Some("rust-negative"),
                ..DetailedGenerate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::InvalidRequest,
            ..
        })
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-server-starting",
                ..Generate::default()
            })
            .await,
        Err(ImageError {
            http: HttpError::Rejected(503),
            ..
        })
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    task.abort();
}

#[tokio::test]
async fn vllm_omni_registers_secrets_enforces_model_caps_and_preserves_error_codes() {
    let definitions = Definitions::default();
    VllmOmni::register_secrets(&definitions);
    let url_def = definitions.get("VLLM_OMNI_BASE_URL").unwrap();
    assert!(url_def.required);
    assert_eq!(url_def.example.as_deref(), Some("http://localhost:8091"));
    assert_eq!(
        url_def.help_url.as_deref(),
        Some("https://github.com/vllm-project/vllm-omni")
    );
    assert!(!definitions.get("VLLM_OMNI_API_KEY").unwrap().required);
    assert_eq!(
        definitions
            .get("VLLM_OMNI_MODEL")
            .unwrap()
            .example
            .as_deref(),
        Some(QWEN_IMAGE_2_1_MODEL)
    );

    assert!(is_qwen_image_21("Qwen/Qwen-Image-2.1"));
    assert!(is_qwen_image_21("custom/QWEN-IMAGE-2.1"));
    assert!(!is_qwen_image_21("Qwen/Qwen-Image-2.0"));
    assert!(is_minimax_h3_image("MiniMaxAI/MiniMax-H3-Image"));
    assert!(is_minimax_h3_image("minimax-h3-image-highspeed"));
    assert!(!is_minimax_h3_image("black-forest-labs/FLUX.1-dev"));

    let calls = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route(
            "/v1/images/generations",
            post(
                |State(calls): State<Arc<AtomicUsize>>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    assert!(headers.get(header::AUTHORIZATION).is_none());
                    match body["prompt"].as_str().unwrap_or("") {
                        "flux-passthrough" => {
                            assert_eq!(body["model"], "black-forest-labs/FLUX.1-dev");
                            assert_eq!(body["size"], "768x512");
                            Json(json!({"data": [{"b64_json": "cmVzdWx0"}]}))
                                .into_response()
                        }
                        "h3-default-size" => {
                            assert_eq!(body["model"], MINIMAX_H3_IMAGE_MODEL);
                            assert_eq!(body["size"], "4096x4096");
                            Json(json!({"data": [{"b64_json": "cmVzdWx0"}]}))
                                .into_response()
                        }
                        "engine-not-ready" => (
                            StatusCode::SERVICE_UNAVAILABLE,
                            Json(json!({"error": {"code": "engine_initializing", "message": "loading weights"}})),
                        )
                            .into_response(),
                        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
                    }
                },
            ),
        )
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    // Keyless vLLM-Omni server omits Authorization header.
    let provider = VllmOmni::new(None, VllmConfig::new(url)).unwrap();
    assert_eq!(provider.name(), "vllm-omni");

    // Arbitrary model passes requested size verbatim.
    let flux = provider
        .generate(Generate {
            prompt: "flux-passthrough",
            model: Some("black-forest-labs/FLUX.1-dev"),
            size: Some("768x512"),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(flux.model, "black-forest-labs/FLUX.1-dev");
    assert_eq!(flux.images[0].mime_type.as_deref(), Some("image/png"));

    // H3 automatically supplies 4096x4096 when size is omitted.
    let h3 = provider
        .generate(Generate {
            prompt: "h3-default-size",
            model: Some(MINIMAX_H3_IMAGE_MODEL),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(h3.model, MINIMAX_H3_IMAGE_MODEL);

    // Diagnostic error retains HTTP status and bounded vendor code without retrying.
    let err = provider
        .generate_with_diagnostics(Generate {
            prompt: "engine-not-ready",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err.http, HttpError::Rejected(503));
    assert_eq!(err.code(), Some("engine_initializing"));
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    // Client-side validation rejects H3 invalid steps, guidance, and non-PNG transform format.
    for bad in [
        DetailedGenerate {
            prompt: "x",
            model: Some(MINIMAX_H3_IMAGE_MODEL),
            steps: Some(20),
            ..DetailedGenerate::default()
        },
        DetailedGenerate {
            prompt: "x",
            model: Some(MINIMAX_H3_IMAGE_MODEL),
            guidance_scale: Some(4.0),
            ..DetailedGenerate::default()
        },
    ] {
        assert_eq!(
            provider.generate_detailed(bad).await.err().unwrap().http,
            HttpError::InvalidRequest
        );
    }
    assert_eq!(
        provider
            .transform(Transform {
                image: ImageInput::Bytes(PNG),
                strength: None,
                generation: DetailedGenerate {
                    prompt: "x",
                    model: Some(MINIMAX_H3_IMAGE_MODEL),
                    output_format: Some(OutputFormat::Webp),
                    ..DetailedGenerate::default()
                }
            })
            .await
            .err()
            .unwrap()
            .http,
        HttpError::InvalidRequest
    );

    // Reference caps: Qwen max 10 (image + 9 = 10 ok, image + 10 = 11 rejected), H3 max 16 (image + 16 = 17 rejected).
    let qwen_overflow = [ImageInput::Bytes(PNG); QWEN_IMAGE_2_1_MAX_REFERENCE_IMAGES];
    assert_eq!(
        provider
            .edit_with_diagnostics(Edit {
                image: ImageInput::Bytes(PNG),
                images: &qwen_overflow,
                prompt: "overflow",
                mask: None,
                model: Some(QWEN_IMAGE_2_1_MODEL),
                count: None,
                size: None,
                response_format: None,
            })
            .await
            .err()
            .unwrap()
            .http,
        HttpError::InvalidRequest
    );
    let h3_overflow = [ImageInput::Bytes(PNG); MINIMAX_H3_IMAGE_MAX_REFERENCE_IMAGES];
    assert_eq!(
        provider
            .edit_with_diagnostics(Edit {
                image: ImageInput::Bytes(PNG),
                images: &h3_overflow,
                prompt: "overflow",
                mask: None,
                model: Some(MINIMAX_H3_IMAGE_MODEL),
                count: None,
                size: None,
                response_format: None,
            })
            .await
            .err()
            .unwrap()
            .http,
        HttpError::InvalidRequest
    );
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    server.abort();
}
