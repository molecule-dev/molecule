use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::{Multipart, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use molecule_api::ai_image_generation::ImageError;
use molecule_api::ai_image_generation::{
    Edit, Generate, IMAGE_GENERATION, ImageInput, ImageProvider, ResponseFormat,
};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_image_generation::{OpenAi, OpenAiConfig};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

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
#[ignore = "requires the exact published OpenAI image provider"]
async fn openai_images_match_published_generation_edit_and_retry_contracts() {
    let module = std::env::var_os("MOLECULE_TEST_OPENAI_IMAGE_JS_MODULE")
        .expect("set the published OpenAI image provider entry point");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/openai-reference.mjs");
    let (calls, mut recorded) = mpsc::unbounded_channel();
    let routes = Router::new()
        .route("/v1/images/generations", post(compare_generation))
        .route("/v1/images/edits", post(compare_edit))
        .with_state(Comparison {
            calls,
            attempt: Arc::default(),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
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
        "published OpenAI image fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut expected_calls = Vec::new();
    while let Ok(call) = recorded.try_recv() {
        expected_calls.push(call);
    }
    assert_eq!(expected_calls.len(), 20);

    let provider = |key, config| OpenAi::new(&SecretValue::new(key), config).unwrap();
    let defaults = || OpenAiConfig {
        base_url: base_url.clone(),
        ..OpenAiConfig::default()
    };
    let api = provider("rust-image-fixture", defaults());
    let configured = provider(
        "rust-image-fixture",
        OpenAiConfig {
            default_model: "dall-e-3-custom".to_owned(),
            default_size: "auto".to_owned(),
            default_quality: Some("hd".to_owned()),
            ..defaults()
        },
    );
    let blank_quality = provider(
        "rust-image-fixture",
        OpenAiConfig {
            default_quality: Some(String::new()),
            ..defaults()
        },
    );
    let gateway = provider("", defaults());
    let request = |prompt| Generate {
        prompt,
        ..Generate::default()
    };
    let unpadded = STANDARD_NO_PAD.encode(PNG_SIGNATURE);
    let padded = STANDARD.encode(PNG_SIGNATURE);
    let results = [
        api.generate(request("rust-default")).await.unwrap(),
        api.generate(Generate {
            model: Some("gpt-image-1-mini"),
            size: Some(" 91.5 x 200 "),
            count: Some(2),
            quality: Some("low"),
            style: Some("vivid"),
            response_format: Some(ResponseFormat::Url),
            ..request("rust-gpt")
        })
        .await
        .unwrap(),
        api.generate(Generate {
            size: Some("auto"),
            response_format: Some(ResponseFormat::Base64),
            ..request("rust-gpt-auto")
        })
        .await
        .unwrap(),
        configured
            .generate(Generate {
                quality: Some(""),
                ..request("rust-configured")
            })
            .await
            .unwrap(),
        configured
            .generate(Generate {
                size: Some("1920x1080"),
                response_format: Some(ResponseFormat::Base64),
                ..request("rust-classic")
            })
            .await
            .unwrap(),
        blank_quality
            .generate(Generate {
                model: Some("custom-image"),
                size: Some("768x512"),
                ..request("rust-other")
            })
            .await
            .unwrap(),
        api.edit(Edit {
            prompt: "rust-edit-all",
            image: ImageInput::Bytes(PNG_SIGNATURE),
            images: &[],
            mask: Some(ImageInput::Base64(&unpadded)),
            count: Some(2),
            size: Some("1024x1024"),
            model: None,
            response_format: None,
        })
        .await
        .unwrap(),
        api.edit(Edit {
            prompt: "rust-edit-default",
            image: ImageInput::Base64(&padded),
            images: &[],
            mask: None,
            count: None,
            size: None,
            model: None,
            response_format: None,
        })
        .await
        .unwrap(),
        gateway.generate(request("rust-keyless")).await.unwrap(),
        api.generate(request("rust-retry-all")).await.unwrap(),
    ];
    assert_eq!(json!(results), reference["results"]);
    let errors = [
        ("rust-bad-key", HttpError::Rejected(401)),
        ("rust-server-error", HttpError::Rejected(500)),
        ("rust-rate-limited", HttpError::Rejected(429)),
        ("rust-malformed", HttpError::InvalidResponse),
    ];
    for (prompt, expected) in errors {
        let result = api.generate(request(prompt)).await;
        let Err(error) = result else {
            panic!("expected rejection for {prompt}")
        };
        assert_eq!(error.http, expected);
        assert!(!error.to_string().contains("rust-redact"));
    }
    assert_eq!(json!(errors.map(|(prompt, _)| prompt)), reference["errors"]);
    assert_eq!(api.name(), reference["name"]);
    assert_eq!(reference["methods"], json!(["generate", "edit"]));
    assert!(api.capabilities().edit);
    assert!(
        !api.capabilities().detailed_generate
            && !api.capabilities().transform
            && !api.capabilities().upscale
    );
    let definitions = Definitions::default();
    OpenAi::register_secrets(&definitions);
    let secret = definitions.get("OPENAI_API_KEY").unwrap();
    assert_eq!(
        json!([{
            "key": secret.key, "description": secret.description, "helpUrl": secret.help_url,
            "required": secret.required, "example": secret.example,
        }]),
        reference["secrets"]
    );

    for expected in expected_calls {
        assert_eq!(recorded.try_recv().unwrap(), expected);
    }
    assert!(recorded.try_recv().is_err());
    server.abort();
}

#[derive(Clone)]
struct Comparison {
    calls: mpsc::UnboundedSender<Value>,
    attempt: Arc<AtomicUsize>,
}

async fn compare_generation(
    State(state): State<Comparison>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    state.calls.send(json!({
        "operation": "generation", "authorization": headers[header::AUTHORIZATION].to_str().unwrap(),
        "body": body,
    })).unwrap();
    match body["prompt"].as_str().unwrap() {
        "rust-retry-all" => {
            let attempt = state.attempt.fetch_add(1, Ordering::SeqCst) % 4;
            if let Some(code) = [429, 503, 529].get(attempt) {
                return (
                    StatusCode::from_u16(*code).unwrap(),
                    [(header::RETRY_AFTER, "0")],
                )
                    .into_response();
            }
        }
        "rust-bad-key" => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({"error":{"message":"rust-redact-vendor-message"}})),
            )
                .into_response();
        }
        "rust-server-error" => {
            return (StatusCode::INTERNAL_SERVER_ERROR, "rust-redact-raw-message").into_response();
        }
        "rust-rate-limited" => {
            return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "0")]).into_response();
        }
        "rust-malformed" => {
            return ([(header::CONTENT_TYPE, "application/json")], "{").into_response();
        }
        _ => {}
    }
    Json(comparison_images()).into_response()
}

async fn compare_edit(
    State(state): State<Comparison>,
    headers: HeaderMap,
    mut form: Multipart,
) -> Json<Value> {
    let mut parts = Vec::new();
    while let Some(field) = form.next_field().await.unwrap() {
        let name = field.name().unwrap().to_owned();
        let part = if let Some(file) = field.file_name() {
            let file = file.to_owned();
            let mime = field.content_type().unwrap().to_owned();
            json!({"name": name, "file": file, "mime": mime, "base64": STANDARD.encode(field.bytes().await.unwrap())})
        } else {
            json!({"name": name, "value": field.text().await.unwrap()})
        };
        parts.push(part);
    }
    state
        .calls
        .send(json!({
            "operation": "edit", "authorization": headers[header::AUTHORIZATION].to_str().unwrap(),
            "parts": parts,
        }))
        .unwrap();
    Json(comparison_images())
}

fn comparison_images() -> Value {
    json!({"created": 123, "data": [
        {"b64_json": STANDARD.encode(PNG_SIGNATURE), "revised_prompt": "rust-revised"},
        {"url": "https://images.example.test/rust-reference"},
        {"b64_json": "", "url": "", "revised_prompt": ""}
    ]})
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

    let edited = provider
        .edit(Edit {
            image: ImageInput::Bytes(&data),
            images: &[],
            prompt: "rust-live fixture. Change the solid green circle to solid blue. Keep the white background and omit text.",
            mask: None,
            model: Some("gpt-image-2"),
            count: Some(1),
            size: Some("1024x1024"),
            response_format: None,
        })
        .await
        .expect("OpenAI image editing failed");
    assert_eq!(edited.images.len(), 1);
    let edited = STANDARD
        .decode(
            edited.images[0]
                .base64
                .as_deref()
                .expect("inline edited image"),
        )
        .expect("inline edited image encoding invalid");
    assert!(edited.starts_with(PNG_SIGNATURE) && edited.len() > PNG_SIGNATURE.len());
    assert_ne!(data, edited, "editing returned unchanged bytes");
}
