use axum::body::Bytes;
use axum::extract::{OriginalUri, Path, State};
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use http::{HeaderMap, StatusCode};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::ai_video_generation::{CameraMotion, Generate, JobState, VideoProvider};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_video_generation::{
    LTX_CAMERA_MOTIONS, LTX_DEFAULT_BASE_URL, LTX_DEFAULT_MODEL, LTX_DEFAULT_RESOLUTION,
    LTX_DEFAULT_TIMEOUT, LTX_MODELS, Ltx, LtxConfig,
};
use serde_json::{Value, json};

const FIXTURE_KEY: &str = "fixture-ltx-key";
const JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0x01];

fn assert_auth(headers: &HeaderMap) {
    assert_eq!(headers["authorization"], format!("Bearer {FIXTURE_KEY}"));
}

async fn submit(
    Path(endpoint): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    assert_auth(&headers);
    if body["prompt"] == "rust-vendor-denied" {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":{"type":"rate_limit"}})),
        );
    }
    let id = match body["prompt"].as_str().expect("prompt") {
        "rust-invalid-job" => "fake/%2e%2e",
        "rust-missing-output" => "empty-output",
        "rust-failed-job" => "failed-output",
        "rust-text-video" => {
            assert_eq!(endpoint, "text-to-video");
            assert_eq!(
                body,
                json!({"prompt":"rust-text-video", "model":"ltx-2-5-fast", "resolution":"1280x720", "duration":null})
            );
            "namespace/raw%2f+1"
        }
        "rust-image-video" => {
            assert_eq!(endpoint, "image-to-video");
            assert_eq!(body["model"], "ltx-2-3-pro");
            assert_eq!(body["resolution"], "720x1280");
            assert_eq!(body["duration"].as_f64(), Some(8.0));
            assert_eq!(body["fps"].as_f64(), Some(24.0));
            assert_eq!(body["generate_audio"], false);
            assert_eq!(body["camera_motion"], "dolly_in");
            assert_eq!(body["image_uri"], "ltx:temporary-image");
            "image-job"
        }
        prompt => panic!("unexpected fixture prompt {prompt}"),
    };
    (
        StatusCode::ACCEPTED,
        Json(json!({"id":id,"created_at":"2026-01-01T00:00:00Z"})),
    )
}

async fn ticket(State(endpoint): State<String>, headers: HeaderMap, body: Bytes) -> Json<Value> {
    assert_auth(&headers);
    assert!(body.is_empty());
    Json(
        json!({"upload_url":format!("{endpoint}/storage?signature=fixture"),"storage_uri":"ltx:temporary-image","required_headers":{"x-upload-fixture":"checked"}}),
    )
}

async fn upload(OriginalUri(uri): OriginalUri, headers: HeaderMap, body: Bytes) -> StatusCode {
    assert_eq!(headers["content-type"], "image/jpeg");
    assert_eq!(headers["x-upload-fixture"], "checked");
    assert!(!headers.contains_key("authorization"));
    assert_eq!(uri.query(), Some("signature=fixture"));
    assert_eq!(body.as_ref(), JPEG);
    StatusCode::NO_CONTENT
}

async fn status(OriginalUri(uri): OriginalUri, headers: HeaderMap) -> Json<Value> {
    assert_auth(&headers);
    let body = match uri.path() {
        "/v2/text-to-video/namespace/raw%252f+1" => {
            json!({"status":"completed","result":{"video_url":"https://cdn.example/rust-result.mp4"},"completed_at":"2026-01-01T00:05:00Z"})
        }
        "/v2/image-to-video/image-job" => json!({"status":"processing"}),
        "/v2/text-to-video/empty-output" => json!({"status":"completed"}),
        "/v2/text-to-video/failed-output" => {
            json!({"status":"failed","error":{"type":"content_filtered_error","message":"Policy filtered the fixture."}})
        }
        path => panic!("unexpected fixture path {path}"),
    };
    Json(body)
}

#[tokio::test]
async fn ltx_async_contract_validates_jobs_uploads_and_provider_failures() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let base_url = format!("http://{}", listener.local_addr().expect("local address"));
    let router = Router::new()
        .route("/v2/{endpoint}", post(submit))
        .route("/v2/{endpoint}/{*id}", get(status))
        .route("/v1/upload", post(ticket))
        .route("/storage", put(upload))
        .with_state(base_url.clone());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    let provider = Ltx::new(
        &SecretValue::new(FIXTURE_KEY.to_owned()),
        LtxConfig {
            base_url,
            ..LtxConfig::default()
        },
    )
    .expect("provider");
    assert_eq!(provider.name(), "ltx");
    assert!(!provider.supports_upscale());

    let text = provider
        .generate(Generate {
            prompt: "rust-text-video",
            ..Generate::default()
        })
        .await
        .expect("text job");
    assert_eq!(text.id, "ltx/text-to-video/ltx-2-5-fast/namespace/raw%2f+1");
    assert_eq!(text.created_at.as_deref(), Some("2026-01-01T00:00:00Z"));
    let complete = provider.status(&text.id).await.expect("completed job");
    assert_eq!(complete.status, JobState::Completed);
    assert_eq!(
        complete.completed_at.as_deref(),
        Some("2026-01-01T00:05:00Z")
    );
    assert_eq!(
        complete.result.expect("output").url.as_deref(),
        Some("https://cdn.example/rust-result.mp4")
    );

    for image in [
        ImageInput::Bytes(JPEG),
        ImageInput::Uri(" ltx:temporary-image "),
    ] {
        let job = provider
            .generate(Generate {
                prompt: "rust-image-video",
                image: Some(image),
                model: Some("ltx-2-3-pro"),
                width: Some(720),
                height: Some(1280),
                duration_seconds: Some(7.5),
                fps: Some(23.8),
                generate_audio: Some(false),
                camera_motion: Some(CameraMotion::DollyIn),
                ..Generate::default()
            })
            .await
            .expect("image job");
        assert_eq!(
            provider.status(&job.id).await.expect("polled image").status,
            JobState::Processing
        );
    }
    for invalid in [
        Generate {
            model: Some("ltx-2-3-fast"),
            ..Generate::default()
        },
        Generate {
            duration_seconds: Some(f64::NAN),
            ..Generate::default()
        },
        Generate {
            resolution: Some("480p"),
            ..Generate::default()
        },
        Generate {
            fps: Some(f64::INFINITY),
            ..Generate::default()
        },
    ] {
        assert_eq!(
            provider.generate(invalid).await.err(),
            Some(HttpError::InvalidRequest)
        );
    }
    for id in [
        "ltx/text-to-video/ltx-2-5-fast/./x",
        "ltx/image-to-video/ltx-2-5-fast/a/%2E%2e",
        "ltx/text-to-video/unknown/local",
        "ltx/image-to-video/ltx-2-5-fast/file?query",
    ] {
        assert_eq!(
            provider.status(id).await.err(),
            Some(HttpError::InvalidRequest)
        );
    }
    assert_eq!(
        provider
            .generate(Generate {
                prompt: "rust-invalid-job",
                ..Generate::default()
            })
            .await
            .err(),
        Some(HttpError::Rejected(502))
    );
    assert_eq!(
        provider
            .generate(Generate {
                prompt: "rust-vendor-denied",
                ..Generate::default()
            })
            .await
            .err(),
        Some(HttpError::Rejected(429))
    );
    let missing = provider
        .generate(Generate {
            prompt: "rust-missing-output",
            ..Generate::default()
        })
        .await
        .expect("submitted");
    assert_eq!(
        provider.status(&missing.id).await.err(),
        Some(HttpError::Rejected(502))
    );
    let failed = provider
        .generate(Generate {
            prompt: "rust-failed-job",
            ..Generate::default()
        })
        .await
        .expect("submitted");
    let failed = provider.status(&failed.id).await.expect("polled failure");
    assert_eq!(failed.status, JobState::Failed);
    assert_eq!(
        failed.error.expect("failure").error_type.as_deref(),
        Some("content_filtered_error")
    );
    server.abort();
}

#[tokio::test]
async fn ltx_constants_secrets_diagnostics_and_integer_serialization() {
    assert_eq!(
        LTX_MODELS,
        ["ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro"]
    );
    assert_eq!(LTX_CAMERA_MOTIONS.len(), 8);
    assert_eq!(LTX_DEFAULT_BASE_URL, "https://api.ltx.io");
    assert_eq!(LTX_DEFAULT_MODEL, "ltx-2-5-fast");
    assert_eq!(LTX_DEFAULT_RESOLUTION, "1280x720");
    assert_eq!(LTX_DEFAULT_TIMEOUT, std::time::Duration::from_secs(120));

    let definitions = Definitions::default();
    Ltx::register_secrets(&definitions);
    let api_key = definitions.get("LTXV_API_KEY").unwrap();
    assert!(api_key.required);
    assert_eq!(
        api_key.help_url.as_deref(),
        Some("https://console.ltx.video")
    );
    let model_def = definitions.get("LTX_MODEL").unwrap();
    assert!(!model_def.required);
    assert_eq!(model_def.example.as_deref(), Some(LTX_DEFAULT_MODEL));
    let base_def = definitions.get("LTX_BASE_URL").unwrap();
    assert!(!base_def.required);
    assert_eq!(base_def.example.as_deref(), Some(LTX_DEFAULT_BASE_URL));

    let router = Router::new()
        .route(
            "/v2/{endpoint}",
            post(|Path(endpoint): Path<String>, Json(body): Json<Value>| async move {
                match body["prompt"].as_str().unwrap_or("") {
                    "err-402" => (
                        StatusCode::PAYMENT_REQUIRED,
                        Json(json!({
                            "type": "error",
                            "error": {"type": "insufficient_funds_error", "message": "Not enough credits"}
                        })),
                    )
                        .into_response(),
                    "err-503-text" => {
                        (StatusCode::SERVICE_UNAVAILABLE, "temporarily unavailable").into_response()
                    }
                    "err-non-json-200" => (StatusCode::OK, "<html>waf</html>").into_response(),
                    "int-check" => {
                        assert_eq!(endpoint, "image-to-video");
                        assert_eq!(body["duration"].as_u64(), Some(8));
                        assert!(body["duration"].is_u64());
                        assert_eq!(body["fps"].as_i64(), Some(25));
                        assert!(body["fps"].is_i64());
                        assert_eq!(body["image_uri"], "https://cdn.example.com/first.png");
                        (StatusCode::ACCEPTED, Json(json!({"id": "job-int"}))).into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response(),
                }
            }),
        )
        .route(
            "/v1/upload",
            post(|| async { Json(json!({})) }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let provider = Ltx::new(
        &SecretValue::new(FIXTURE_KEY.to_owned()),
        LtxConfig {
            base_url,
            ..LtxConfig::default()
        },
    )
    .unwrap();

    // Integer duration & fps serialization + https:// URI passthrough.
    let job = provider
        .generate_with_diagnostics(Generate {
            prompt: "int-check",
            model: Some("ltx-2-5-pro"),
            duration_seconds: Some(7.6),
            fps: Some(25.0),
            resolution: Some("1080x1920"),
            image: Some(ImageInput::Uri("https://cdn.example.com/first.png")),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(job.id, "ltx/image-to-video/ltx-2-5-pro/job-int");

    // Structured error code extraction on 402, absent code on non-JSON 503, 502 on non-JSON 200.
    let err402 = provider
        .generate_with_diagnostics(Generate {
            prompt: "err-402",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err402.http, HttpError::Rejected(402));
    assert_eq!(err402.code(), Some("insufficient_funds_error"));

    let err503 = provider
        .generate_with_diagnostics(Generate {
            prompt: "err-503-text",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err503.http, HttpError::Rejected(503));
    assert_eq!(err503.code(), None);

    let err502 = provider
        .generate_with_diagnostics(Generate {
            prompt: "err-non-json-200",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err502.http, HttpError::Rejected(502));

    // Malformed upload ticket fails with 502; credential-bearing image URI fails locally with 400.
    assert_eq!(
        provider
            .generate_with_diagnostics(Generate {
                prompt: "int-check",
                image: Some(ImageInput::Bytes(JPEG)),
                ..Generate::default()
            })
            .await
            .err()
            .unwrap()
            .http,
        HttpError::Rejected(502)
    );
    assert_eq!(
        provider
            .generate_with_diagnostics(Generate {
                prompt: "int-check",
                image: Some(ImageInput::Uri("https://user:pass@cdn.example.com/a.png")),
                ..Generate::default()
            })
            .await
            .err()
            .unwrap()
            .http,
        HttpError::InvalidRequest
    );
    server.abort();
}
