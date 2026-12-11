use std::collections::BTreeMap;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use axum::extract::{Multipart, OriginalUri, Path, State};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use http::{HeaderMap, StatusCode};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::ai_video_generation::{CameraMotion, Generate, JobState, VideoProvider};
use molecule_api::http::HttpError;
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_video_generation::{
    KANDINSKY_6_DEFAULT_SIZE, KANDINSKY_6_DIMENSION_MULTIPLE, KANDINSKY_6_DISTILL_GUIDANCE_SCALE,
    KANDINSKY_6_DISTILL_STEPS, KANDINSKY_6_FPS, KANDINSKY_6_LITE_DISTILL_MODEL, KANDINSKY_MODEL,
    Kandinsky, KandinskyConfig, frames_for_duration, is_kandinsky_distilled, kandinsky_dimension,
};
use serde_json::{Value, json};

const WEBP: &[u8] = b"RIFF1234WEBPfixture";
const MP4: &[u8] = b"\0\0\0\x14ftypmp42rust-fixture";
const KEY: &str = "fixture-kandinsky";

async fn submit(headers: HeaderMap, mut form: Multipart) -> impl IntoResponse {
    assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
    let mut fields = BTreeMap::new();
    while let Some(field) = form.next_field().await.expect("field") {
        let name = field.name().expect("part name").to_owned();
        if name == "input_reference" {
            assert_eq!(field.file_name(), Some("first-frame.webp"));
            assert_eq!(field.content_type(), Some("image/webp"));
            assert_eq!(field.bytes().await.expect("image").as_ref(), WEBP);
        } else {
            assert!(
                fields
                    .insert(name, field.text().await.expect("text"))
                    .is_none()
            );
        }
    }
    let id = match fields["prompt"].as_str() {
        "rust-malformed-result" => "namespace/../result",
        "rust-base-clip" => {
            assert_eq!(fields["model"], "kandinskylab/rust-fixture-base");
            assert_eq!(fields["size"], "512x768");
            assert_eq!(fields["guidance_scale"], "5");
            assert!(!fields.contains_key("num_inference_steps"));
            "base-result"
        }
        "rust-distilled-clip" => {
            let expected = BTreeMap::from([
                ("model", KANDINSKY_MODEL),
                ("prompt", "rust-distilled-clip"),
                ("size", "96x480"),
                ("negative_prompt", "caption"),
                ("fps", "24"),
                ("num_frames", "121"),
                ("num_inference_steps", "10"),
                ("guidance_scale", "1"),
                ("seed", "42"),
                ("sample_audio", "false"),
            ]);
            assert_eq!(
                fields
                    .iter()
                    .map(|(name, value)| (name.as_str(), value.as_str()))
                    .collect::<BTreeMap<_, _>>(),
                expected
            );
            "namespace/rust-job"
        }
        other => panic!("unexpected fixture {other}"),
    };
    (
        StatusCode::ACCEPTED,
        Json(json!({"id":id,"created_at":0.25})),
    )
}

async fn status(
    Path(id): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Json<Value> {
    if id == "namespace/rust-job" {
        assert!(uri.path().ends_with("namespace%2Frust-job"));
    }
    if id != "public" {
        assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
    } else {
        assert!(!headers.contains_key("authorization"));
    }
    let response = match id.as_str() {
        "namespace/rust-job" | "retry" | "public" => {
            json!({"status":"completed","model":KANDINSKY_MODEL,"created_at":0.25,"completed_at":"2026-01-01T12:00:00Z","duration_s":5,"expires_at":1730000000})
        }
        "queued" => json!({"status":"queued","created_at":1e300}),
        "base-result" => json!({"status":"in_progress"}),
        "failed" => json!({"status":"failed","error":{"code":27,"message":"Rendering failed."}}),
        "unknown" => json!({"status":"new-status"}),
        _ => panic!("unexpected fixture id {id}"),
    };
    Json(response)
}

#[derive(Default)]
struct Downloads {
    normal: AtomicUsize,
    retry: AtomicUsize,
}

async fn download(
    Path(id): Path<String>,
    State(downloads): State<Arc<Downloads>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    assert_eq!(headers["authorization"], format!("Bearer {KEY}"));
    if id == "retry" && downloads.retry.fetch_add(1, Ordering::SeqCst) == 0 {
        return (StatusCode::SERVICE_UNAVAILABLE, &b""[..]);
    }
    if id != "retry" {
        assert_eq!(id, "namespace/rust-job");
        downloads.normal.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    (StatusCode::OK, MP4)
}

#[tokio::test]
async fn kandinsky_video_contract_covers_geometry_auth_and_bounded_content_reuse() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let base = format!(
        "http://{}/gpu",
        listener.local_addr().expect("local address")
    );
    let downloads = Arc::new(Downloads::default());
    let router = Router::new()
        .route("/gpu/v1/videos", post(submit))
        .route("/gpu/v1/videos/{id}", get(status))
        .route("/gpu/v1/videos/{id}/content", get(download))
        .with_state(Arc::clone(&downloads));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.expect("serve") });
    let key = SecretValue::new(KEY.to_owned());
    let provider =
        Kandinsky::new(KandinskyConfig::new(format!("{base}/v1/")), Some(&key)).expect("provider");
    assert_eq!(provider.name(), "kandinsky");
    assert!(!provider.supports_upscale());

    let job = provider
        .generate(Generate {
            prompt: "rust-distilled-clip",
            negative_prompt: Some("caption"),
            image: Some(ImageInput::Bytes(WEBP)),
            width: Some(100),
            height: Some(481),
            fps: Some(24.0),
            duration_seconds: Some(5.0),
            seed: Some(42),
            generate_audio: Some(false),
            camera_motion: Some(CameraMotion::DollyIn),
            ..Generate::default()
        })
        .await
        .expect("job");
    assert_eq!(job.id, "namespace/rust-job");
    assert_eq!(job.created_at.as_deref(), Some("1970-01-01T00:00:00.250Z"));
    let (first, second) = tokio::join!(provider.status(&job.id), provider.status(&job.id));
    for result in [first, second, provider.status(&job.id).await] {
        let state = result.expect("status");
        assert_eq!(state.status, JobState::Completed);
        let delivered = state.result.expect("delivery");
        assert_eq!(delivered.data.as_deref(), Some(MP4));
        assert_eq!(delivered.url, None);
        assert_eq!(delivered.mime_type.as_deref(), Some("video/mp4"));
        assert_eq!(delivered.duration_seconds, Some(5.0));
        assert!(delivered.expires_at.is_some());
    }
    assert_eq!(downloads.normal.load(Ordering::SeqCst), 1);
    assert_eq!(
        provider.status("retry").await.err(),
        Some(HttpError::Rejected(503))
    );
    assert!(
        provider
            .status("retry")
            .await
            .expect("retried download")
            .result
            .expect("result")
            .data
            .is_some()
    );
    assert_eq!(downloads.retry.load(Ordering::SeqCst), 2);

    let open = Kandinsky::new(KandinskyConfig::new(&base), None).expect("public provider");
    let status = open.status("public").await.expect("open job");
    let public = status.result.expect("public result");
    assert_eq!(public.url, Some(format!("{base}/v1/videos/public/content")));
    assert_eq!(public.data, None);
    let base_job = provider
        .generate(Generate {
            prompt: "rust-base-clip",
            model: Some("kandinskylab/rust-fixture-base"),
            resolution: Some("512x768"),
            guidance_scale: Some(5.0),
            ..Generate::default()
        })
        .await
        .expect("base job");
    assert_eq!(
        provider
            .status(&base_job.id)
            .await
            .expect("processing")
            .status,
        JobState::Processing
    );
    let queued = provider.status("queued").await.expect("queued");
    assert_eq!(queued.status, JobState::Pending);
    assert_eq!(queued.created_at, None);
    assert_eq!(
        provider
            .status("failed")
            .await
            .expect("failure status")
            .error
            .expect("error")
            .error_type
            .as_deref(),
        Some("27")
    );
    assert_eq!(
        provider.status("unknown").await.err(),
        Some(HttpError::InvalidResponse)
    );
    for id in ["..", "job/%2e%2E/result", "job//result", "job?outside"] {
        assert_eq!(
            provider.status(id).await.err(),
            Some(HttpError::InvalidRequest)
        );
    }
    for input in [
        Generate {
            guidance_scale: Some(5.0),
            ..Generate::default()
        },
        Generate {
            duration_seconds: Some(f64::MAX),
            ..Generate::default()
        },
        Generate {
            fps: Some(f64::NAN),
            ..Generate::default()
        },
    ] {
        assert_eq!(
            provider.generate(input).await.err(),
            Some(HttpError::InvalidRequest)
        );
    }
    assert_eq!(
        provider
            .generate(Generate {
                prompt: "rust-malformed-result",
                ..Generate::default()
            })
            .await
            .err(),
        Some(HttpError::Rejected(502))
    );
    server.abort();
}

#[tokio::test]
async fn kandinsky_helpers_secrets_and_error_redaction() {
    assert_eq!(KANDINSKY_6_LITE_DISTILL_MODEL, KANDINSKY_MODEL);
    assert_eq!(KANDINSKY_6_DEFAULT_SIZE, "864x480");
    assert_eq!(KANDINSKY_6_FPS, 24.0);
    assert_eq!(KANDINSKY_6_DISTILL_STEPS, 10);
    assert_eq!(KANDINSKY_6_DISTILL_GUIDANCE_SCALE, 1.0);
    assert_eq!(KANDINSKY_6_DIMENSION_MULTIPLE, 16);

    assert!(is_kandinsky_distilled(KANDINSKY_6_LITE_DISTILL_MODEL));
    assert!(is_kandinsky_distilled(
        "kandinskylab/Kandinsky-6.0-Pro-DISTILL-5s-Diffusers"
    ));
    assert!(!is_kandinsky_distilled(
        "kandinskylab/Kandinsky-6.0-Pro-5s-Diffusers"
    ));

    assert_eq!(kandinsky_dimension(481.0).unwrap(), 480);
    assert_eq!(kandinsky_dimension(100.0).unwrap(), 96);
    assert_eq!(kandinsky_dimension(864.0).unwrap(), 864);
    assert_eq!(kandinsky_dimension(8.0).unwrap(), 16);
    assert_eq!(kandinsky_dimension(0.0).unwrap(), 16);
    assert_eq!(kandinsky_dimension(-10.0).unwrap(), 16);
    assert_eq!(
        kandinsky_dimension(f64::NAN).unwrap_err(),
        HttpError::InvalidRequest
    );

    assert_eq!(frames_for_duration(5.0, 24.0).unwrap(), 121);
    assert_eq!(frames_for_duration(5.2, 24.0).unwrap(), 125);
    assert_eq!(frames_for_duration(6.0, 24.0).unwrap(), 145);
    assert_eq!(frames_for_duration(1.0, 24.0).unwrap(), 25);
    assert_eq!(
        frames_for_duration(1e308, 24.0).unwrap_err(),
        HttpError::InvalidRequest
    );

    let definitions = Definitions::default();
    Kandinsky::register_secrets(&definitions);
    let base_secret = definitions.get("KANDINSKY_BASE_URL").unwrap();
    assert!(base_secret.required);
    assert_eq!(
        base_secret.help_url.as_deref(),
        Some("https://github.com/kandinskylab/kandinsky-6")
    );
    assert_eq!(
        base_secret.example.as_deref(),
        Some("http://localhost:8091")
    );
    let key_secret = definitions.get("KANDINSKY_API_KEY").unwrap();
    assert!(!key_secret.required);
    assert!(key_secret.help_url.is_some());
    let model_secret = definitions.get("KANDINSKY_MODEL").unwrap();
    assert!(!model_secret.required);
    assert_eq!(model_secret.example.as_deref(), Some(KANDINSKY_MODEL));

    // Stub server verifying bounded 8-entry content cache eviction + error code redaction.
    let hits: Arc<std::sync::Mutex<BTreeMap<String, usize>>> =
        Arc::new(std::sync::Mutex::new(BTreeMap::new()));
    let router = Router::new()
        .route(
            "/v1/videos",
            post(|mut form: Multipart| async move {
                let mut prompt = String::new();
                while let Some(field) = form.next_field().await.unwrap() {
                    if field.name() == Some("prompt") {
                        prompt = field.text().await.unwrap();
                    }
                }
                match prompt.as_str() {
                    "err-400" => (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error":{"code":400,"message":"secret-body-ignored"}})),
                    )
                        .into_response(),
                    "err-leaks-key" => (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error":{"code":"prefix-fixture-kandinsky-suffix"}})),
                    )
                        .into_response(),
                    "err-non-json" => {
                        (StatusCode::OK, "<html>proxy interstitial</html>").into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response(),
                }
            }),
        )
        .route(
            "/v1/videos/{id}",
            get(|Path(id): Path<String>| async move {
                if id == "fail-raw-msg" {
                    return Json(json!({
                        "id": id,
                        "status": "failed",
                        "error": {"code": "OOM", "message": "CUDA out of memory on internal-host"}
                    }));
                }
                if id == "fail-leaks-key" {
                    return Json(json!({
                        "id": id,
                        "status": "failed",
                        "error": {"code": "fixture-kandinsky", "message": "raw"}
                    }));
                }
                Json(json!({"id": id, "status": "completed", "media_type": "video/mp4"}))
            }),
        )
        .route(
            "/v1/videos/{id}/content",
            get(
                |Path(id): Path<String>,
                 State(hits): State<Arc<std::sync::Mutex<BTreeMap<String, usize>>>>| async move {
                    *hits.lock().unwrap().entry(id.clone()).or_default() += 1;
                    (StatusCode::OK, id.into_bytes())
                },
            ),
        )
        .with_state(Arc::clone(&hits));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let key = SecretValue::new(KEY.to_owned());
    let provider = Kandinsky::new(KandinskyConfig::new(&base), Some(&key)).unwrap();

    // Error diagnostics carry safe code, drop codes containing active API key, and map non-JSON 200 to 502.
    let err400 = provider
        .generate_with_diagnostics(Generate {
            prompt: "err-400",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err400.http, HttpError::Rejected(400));
    assert_eq!(err400.code(), Some("400"));

    let leaked = provider
        .generate_with_diagnostics(Generate {
            prompt: "err-leaks-key",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(leaked.http, HttpError::Rejected(400));
    assert_eq!(leaked.code(), None);

    let non_json = provider
        .generate_with_diagnostics(Generate {
            prompt: "err-non-json",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(non_json.http, HttpError::Rejected(502));

    // Failed job always returns static safe message and redacts credential-bearing codes.
    let failed = provider.status("fail-raw-msg").await.unwrap();
    let failed_err = failed.error.unwrap();
    assert_eq!(failed_err.error_type.as_deref(), Some("OOM"));
    assert_eq!(failed_err.message, "Kandinsky video generation failed.");

    let failed_key = provider.status("fail-leaks-key").await.unwrap();
    let failed_key_err = failed_key.error.unwrap();
    assert_eq!(failed_key_err.error_type, None);
    assert_eq!(failed_key_err.message, "Kandinsky video generation failed.");

    // Bounded 8-entry content cache evicts oldest (job-0) when 9th completes, while keeping job-8 cached.
    for index in 0..9 {
        let status = provider.status(&format!("job-{index}")).await.unwrap();
        assert_eq!(
            status.result.unwrap().data.unwrap(),
            format!("job-{index}").into_bytes()
        );
    }
    provider.status("job-8").await.unwrap();
    provider.status("job-0").await.unwrap();
    let counts = hits.lock().unwrap();
    assert_eq!(counts["job-8"], 1);
    assert_eq!(counts["job-0"], 2);
    server.abort();
}
