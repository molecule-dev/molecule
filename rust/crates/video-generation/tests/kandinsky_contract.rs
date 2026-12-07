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
use molecule_api::secrets::SecretValue;
use molecule_api_video_generation::{KANDINSKY_MODEL, Kandinsky, KandinskyConfig};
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
