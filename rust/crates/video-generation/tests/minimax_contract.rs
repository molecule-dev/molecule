use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use molecule_api::ai_image_generation::ImageInput;
use molecule_api::ai_video_generation::{Generate, JobState, VIDEO_GENERATION, VideoProvider};
use molecule_api::bond::Registry;
use molecule_api::http::HttpError;
use molecule_api::secrets::SecretValue;
use molecule_api_video_generation::{
    MINIMAX_MODELS, MiniMaxVideo, MiniMaxVideoConfig, PromptExpansion,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use url::Url;

#[derive(Default)]
struct Calls {
    submit: AtomicUsize,
    poll: AtomicUsize,
}

async fn submit(
    State(calls): State<Arc<Calls>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    calls.submit.fetch_add(1, Ordering::SeqCst);
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-minimax-video-fixture"
    );
    let prompt = body["content"][0]["text"].as_str().unwrap();
    assert_eq!(body["content"][0]["type"], "text");
    match prompt {
        "rust-no-retry" => StatusCode::TOO_MANY_REQUESTS.into_response(),
        "rust-bad-id" => Json(json!({"task_id":"rust/%2e%2e/item"})).into_response(),
        "rust-no-id" => Json(json!({"base_resp":{"status_code":1004}})).into_response(),
        "rust-text" => {
            assert_eq!(
                body,
                json!({"model":"MiniMax-H3","content":[{"type":"text","text":"rust-text"}],"duration":5,"resolution":"768P","ratio":"16:9"})
            );
            Json(json!({"task_id":"rust/tasks/text%2Fclip","base_resp":{"status_code":0}}))
                .into_response()
        }
        "rust-image" => {
            assert_eq!(body["model"], "MiniMax-H3-Max");
            assert_eq!(
                body["content"][1],
                json!({"type":"image_url","image_url":{"url":"data:image/jpeg;base64,/9j/AA=="},"role":"first_frame"})
            );
            assert_eq!(body["extra"], json!({"prompt_expansion_mode":"quality"}));
            assert_eq!(body["duration"], 6);
            assert_eq!(body["resolution"], "480P");
            assert_eq!(body["ratio"], "adaptive");
            Json(json!({"task_id":"rust/image"})).into_response()
        }
        _ => StatusCode::NOT_IMPLEMENTED.into_response(),
    }
}

async fn status(
    State(calls): State<Arc<Calls>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Json<Value> {
    assert_eq!(
        headers[header::AUTHORIZATION],
        "Bearer rust-minimax-video-fixture"
    );
    assert!(!headers.contains_key(header::CONTENT_TYPE));
    calls.poll.fetch_add(1, Ordering::SeqCst);
    let payload = match id.as_str() {
        "rust/tasks/text%2Fclip" => {
            json!({"id":id,"status":"succeeded","model":"MiniMax-H3","created_at":1770000000,"updated_at":1770000030,"duration":5,"content":{"url":"https://download.example.test/rust-clip.mp4"}})
        }
        "rust/pending" => json!({"id":id,"status":"queued","updated_at":1770000030}),
        "rust/running" => json!({"id":id,"status":"running"}),
        "rust/cancelled" => json!({"id":id,"status":"cancelled"}),
        "rust/failed" => {
            json!({"id":id,"status":"failed","error":{"code":101,"message":"rust-fixture-error"}})
        }
        "rust/no-output" => json!({"id":id,"status":"succeeded"}),
        "rust/unknown" => json!({"id":id,"status":"unknown"}),
        _ => panic!("unexpected poll path"),
    };
    Json(json!({"task":payload}))
}

#[tokio::test]
async fn minimax_video_validates_inputs_and_normalizes_async_task_lifecycle() {
    let calls = Arc::new(Calls::default());
    let router = Router::new()
        .route("/v2/video_generation", post(submit))
        .route("/v2/query/video_generation/{*id}", get(status))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let key = SecretValue::new("rust-minimax-video-fixture");
    let registry = Registry::default();
    assert!(registry.get(VIDEO_GENERATION).is_none());
    registry.bond(
        VIDEO_GENERATION,
        Arc::new(
            MiniMaxVideo::new(
                &key,
                MiniMaxVideoConfig {
                    base_url: base_url.clone(),
                    ..MiniMaxVideoConfig::default()
                },
            )
            .unwrap(),
        ),
    );
    let provider = registry.require(VIDEO_GENERATION).unwrap();
    assert!(!provider.supports_upscale());
    let job = provider
        .generate(Generate {
            prompt: "rust-text",
            resolution: Some("1920x1080"),
            duration_seconds: Some(4.5),
            negative_prompt: Some("ignored"),
            generate_audio: Some(false),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(job.id, "rust/tasks/text%2Fclip");
    let completed = provider.status(&job.id).await.unwrap();
    assert_eq!(completed.status, JobState::Completed);
    assert!(
        completed
            .completed_at
            .as_deref()
            .is_some_and(|date| date.ends_with(".000Z"))
    );
    let result = completed.result.unwrap();
    assert_eq!(result.mime_type.as_deref(), Some("video/mp4"));
    assert_eq!(result.duration_seconds, Some(5.0));
    for (id, state) in [
        ("rust/pending", JobState::Pending),
        ("rust/running", JobState::Processing),
        ("rust/cancelled", JobState::Failed),
        ("rust/failed", JobState::Failed),
    ] {
        let observed = provider.status(id).await.unwrap();
        assert_eq!(observed.status, state);
        assert!(observed.result.is_none());
        if id == "rust/pending" {
            assert!(observed.completed_at.is_none());
        }
        if id == "rust/cancelled" {
            assert_eq!(
                observed.error.as_ref().unwrap().error_type.as_deref(),
                Some("cancelled")
            );
        }
        if id == "rust/failed" {
            assert_eq!(
                observed.error.as_ref().unwrap().error_type.as_deref(),
                Some("101")
            );
        }
    }
    assert!(matches!(
        provider.status("rust/no-output").await,
        Err(HttpError::Rejected(502))
    ));
    assert!(matches!(
        provider.status("rust/unknown").await,
        Err(HttpError::InvalidResponse)
    ));
    for bad in [
        "rust/%2E%2e/query",
        "rust?bad",
        "rust//empty",
        "rust\\dot",
        "rust/../query",
    ] {
        assert!(matches!(
            provider.status(bad).await,
            Err(HttpError::InvalidRequest)
        ));
    }
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-no-retry",
                ..Generate::default()
            })
            .await,
        Err(HttpError::Rejected(429))
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-bad-id",
                ..Generate::default()
            })
            .await,
        Err(HttpError::Rejected(502))
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-no-id",
                ..Generate::default()
            })
            .await,
        Err(HttpError::Rejected(502))
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-invalid",
                image: Some(ImageInput::Bytes(&[1, 2])),
                model: Some(MINIMAX_MODELS[2]),
                ..Generate::default()
            })
            .await,
        Err(HttpError::InvalidRequest)
    ));
    assert!(matches!(
        provider
            .generate(Generate {
                prompt: "rust-invalid",
                resolution: Some("640x480"),
                ..Generate::default()
            })
            .await,
        Err(HttpError::InvalidRequest)
    ));
    let max = MiniMaxVideo::new(
        &key,
        MiniMaxVideoConfig {
            base_url,
            default_model: MINIMAX_MODELS[3].to_owned(),
            prompt_expansion: Some(PromptExpansion::Quality),
            ..MiniMaxVideoConfig::default()
        },
    )
    .unwrap();
    let result = max
        .generate(Generate {
            prompt: "rust-image",
            image: Some(ImageInput::Bytes(&[0xff, 0xd8, 0xff, 0])),
            width: Some(640),
            height: Some(480),
            duration_seconds: Some(5.6),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(result.id, "rust/image");
    assert_eq!(calls.poll.load(Ordering::SeqCst), 7);
    assert_eq!(calls.submit.load(Ordering::SeqCst), 5);
    task.abort();
}

#[tokio::test]
#[ignore = "requires configured MiniMax API credentials and access to live video generation"]
async fn minimax_live_generates_one_short_synthetic_video() {
    let key = SecretValue::new(
        std::env::var("MINIMAX_API_KEY").expect("MiniMax video credential missing"),
    );
    let provider = MiniMaxVideo::new(&key, MiniMaxVideoConfig::default())
        .expect("MiniMax video configuration invalid");
    let job=provider.generate(Generate {
        prompt:"rust-live synthetic fixture. Four seconds of a simple blue dot moving across a white background. No text.",
        model:Some(MINIMAX_MODELS[2]),resolution:Some("640x480"),duration_seconds:Some(4.0),..Generate::default()
    }).await.expect("MiniMax video submit failed");
    let result = tokio::time::timeout(Duration::from_secs(8 * 60), async {
        loop {
            let status = provider
                .status(&job.id)
                .await
                .expect("MiniMax video status failed");
            match status.status {
                JobState::Completed => break status.result.expect("completed video data missing"),
                JobState::Failed => panic!("MiniMax video task failed"),
                JobState::Pending | JobState::Processing => {
                    tokio::time::sleep(Duration::from_secs(10)).await
                }
            }
        }
    })
    .await
    .expect("MiniMax video task did not finish in the live test budget");
    assert_eq!(result.mime_type.as_deref(), Some("video/mp4"));
    let url = Url::parse(result.url.as_deref().unwrap()).expect("video delivery URL invalid");
    assert_eq!(url.scheme(), "https");
    assert!(url.username().is_empty() && url.password().is_none());
    // Download a bounded prefix without sending any provider credential to the storage CDN.
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap();
    let mut response = client
        .get(url)
        .header(header::RANGE, "bytes=0-63")
        .send()
        .await
        .map_err(|_| "video storage request failed")
        .unwrap();
    assert!(response.status().is_success());
    let mut prefix = Vec::new();
    while prefix.len() < 16 {
        let chunk = response
            .chunk()
            .await
            .map_err(|_| "video storage read failed")
            .unwrap()
            .expect("video storage responded with no content");
        let needed = 16 - prefix.len();
        prefix.extend_from_slice(&chunk[..needed.min(chunk.len())]);
    }
    assert_eq!(&prefix[4..8], b"ftyp");
}
