use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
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
use molecule_api::secrets::{Definitions, SecretValue};
use molecule_api_video_generation::{
    DEFAULT_BASE_URL, DEFAULT_DURATION_SECONDS, DEFAULT_MODEL, DEFAULT_RATIO, DEFAULT_RESOLUTION,
    DEFAULT_TIMEOUT, MINIMAX_MODELS, MINIMAX_RATIOS, MINIMAX_RESOLUTIONS, MiniMaxVideo,
    MiniMaxVideoConfig, PromptExpansion,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use url::Url;

#[derive(Default)]
struct Calls {
    submit: AtomicUsize,
    poll: AtomicUsize,
    wire: Mutex<Vec<Value>>,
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
    calls.wire.lock().unwrap().push(json!(["POST", body]));
    match prompt {
        "rust-no-retry" => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "error":{"code":"rate_limited","message":"rust-private-fixture-diagnostic"}
            })),
        )
            .into_response(),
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
        "rust-portrait" => Json(json!({"task_id":"rust/portrait"})).into_response(),
        "rust-public-frame" => Json(json!({"task_id":"rust/public-frame"})).into_response(),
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
    calls.wire.lock().unwrap().push(json!(["GET", id]));
    let payload = match id.as_str() {
        "rust/tasks/text%2Fclip" => {
            json!({"id":id,"status":"succeeded","model":"MiniMax-H3","created_at":1770000000,"updated_at":1770000030,"duration":5,"content":{"url":"https://download.example.test/rust-clip.mp4"}})
        }
        "rust/pending" => json!({"id":id,"status":"queued","updated_at":1770000030}),
        "rust/running" => json!({"id":id,"status":"running"}),
        "rust/epoch" => json!({"id":id,"status":"cancelled","created_at":0,"updated_at":1.234}),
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

async fn fixture() -> (String, Arc<Calls>, tokio::task::JoinHandle<()>) {
    let calls = Arc::new(Calls::default());
    let router = Router::new()
        .route("/v2/video_generation", post(submit))
        .route("/v2/query/video_generation/{*id}", get(status))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (base_url, calls, task)
}

#[tokio::test]
async fn minimax_video_validates_inputs_and_normalizes_async_task_lifecycle() {
    let (base_url, calls, task) = fixture().await;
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
async fn minimax_secrets_diagnostics_buckets_and_reference_uris() {
    let definitions = Definitions::default();
    MiniMaxVideo::register_secrets(&definitions);
    assert!(definitions.get("MINIMAX_API_KEY").unwrap().required);
    let base_def = definitions.get("MINIMAX_BASE_URL").unwrap();
    assert!(!base_def.required);
    assert_eq!(base_def.example.as_deref(), Some(DEFAULT_BASE_URL));
    let model_def = definitions.get("MINIMAX_VIDEO_MODEL").unwrap();
    assert!(!model_def.required);
    assert_eq!(model_def.example.as_deref(), Some(DEFAULT_MODEL));

    let (base_url, calls, task) = fixture().await;
    let key = SecretValue::new("rust-minimax-video-fixture");
    let provider = MiniMaxVideo::new(
        &key,
        MiniMaxVideoConfig {
            base_url: format!("{base_url}//"),
            ..MiniMaxVideoConfig::default()
        },
    )
    .unwrap();

    // Diagnostics capture safe vendor error code without leaking private diagnostic text.
    let err = provider
        .generate_with_diagnostics(Generate {
            prompt: "rust-no-retry",
            ..Generate::default()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(err.http, HttpError::Rejected(429));
    assert_eq!(err.code(), Some("rate_limited"));
    assert!(!format!("{err:?}").contains("rust-private-fixture-diagnostic"));

    // 2K portrait on base MiniMax-H3 resolves to 2K + 9:16; 2K rejected on other tiers.
    let portrait = provider
        .generate(Generate {
            prompt: "rust-portrait",
            resolution: Some("1440x2560"),
            duration_seconds: Some(14.9),
            ..Generate::default()
        })
        .await
        .unwrap();
    assert_eq!(portrait.id, "rust/portrait");
    assert_eq!(
        provider
            .generate(Generate {
                prompt: "rust-portrait",
                model: Some(MINIMAX_MODELS[1]),
                resolution: Some("1440x2560"),
                ..Generate::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // Reference URL passthroughs: https://, mm_file://, data:image/png;base64,...; SSRF local URL rejected.
    for uri in [
        "https://example.invalid/rust-input.png",
        "mm_file://file_123-abc",
        "data:image/png;base64,AQID",
    ] {
        let job = provider
            .generate(Generate {
                prompt: "rust-public-frame",
                model: Some(MINIMAX_MODELS[1]),
                image: Some(ImageInput::Uri(uri)),
                ..Generate::default()
            })
            .await
            .unwrap();
        assert_eq!(job.id, "rust/public-frame");
    }
    for bad_uri in [
        "https://user:pass@example.invalid/a.png",
        "http://service.internal/a.png",
        "mm_file://bad/slash",
    ] {
        assert_eq!(
            provider
                .generate(Generate {
                    prompt: "rust-public-frame",
                    model: Some(MINIMAX_MODELS[1]),
                    image: Some(ImageInput::Uri(bad_uri)),
                    ..Generate::default()
                })
                .await
                .err(),
            Some(HttpError::InvalidRequest)
        );
    }

    // Epoch timestamps on cancelled tasks preserve 1970-01-01T00:00:00.000Z and millisecond precision.
    let epoch = provider
        .status_with_diagnostics("rust/epoch")
        .await
        .unwrap();
    assert_eq!(epoch.status, JobState::Failed);
    assert_eq!(
        epoch.created_at.as_deref(),
        Some("1970-01-01T00:00:00.000Z")
    );
    assert_eq!(
        epoch.completed_at.as_deref(),
        Some("1970-01-01T00:00:01.234Z")
    );
    assert_eq!(
        epoch.error.as_ref().unwrap().error_type.as_deref(),
        Some("cancelled")
    );

    // Duration & prompt_expansion validation across tiers.
    for bad in [
        Generate {
            prompt: "rust-text",
            duration_seconds: Some(3.4),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-text",
            model: Some(MINIMAX_MODELS[3]),
            duration_seconds: Some(4.0),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-text",
            duration_seconds: Some(16.0),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-text",
            duration_seconds: Some(f64::NAN),
            ..Generate::default()
        },
        Generate {
            prompt: "   ",
            ..Generate::default()
        },
    ] {
        assert_eq!(
            provider.generate(bad).await.err(),
            Some(HttpError::InvalidRequest)
        );
    }

    // Verify wire payloads recorded for portrait (2K / 9:16 / duration 15) and mm_file / data URIs.
    let wire = calls.wire.lock().unwrap();
    let portrait_req = wire
        .iter()
        .find(|entry| entry[1]["content"][0]["text"] == "rust-portrait")
        .unwrap();
    assert_eq!(portrait_req[1]["resolution"], "2K");
    assert_eq!(portrait_req[1]["ratio"], "9:16");
    assert_eq!(portrait_req[1]["duration"], 15);
    task.abort();
}

#[tokio::test]
#[ignore = "requires the pinned published MiniMax video provider"]
async fn minimax_video_matches_published_tasks_and_safe_diagnostics() {
    let (base, calls, task) = fixture().await;
    let base = format!("{base}//");
    let endpoint = base.clone();
    let module = std::env::var_os("MOLECULE_TEST_MINIMAX_VIDEO_JS_MODULE").unwrap();
    let output = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/minimax-video-reference.mjs"
            ))
            .arg(module)
            .arg(endpoint)
            .env_remove("MINIMAX_API_KEY")
            .env_remove("MINIMAX_BASE_URL")
            .env_remove("MINIMAX_VIDEO_MODEL")
            .output()
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    let definitions = Definitions::default();
    MiniMaxVideo::register_secrets(&definitions);
    let keys = ["MINIMAX_API_KEY", "MINIMAX_BASE_URL", "MINIMAX_VIDEO_MODEL"].map(|key| {
        let key = definitions.get(key).unwrap();
        let mut metadata = json!({"key":key.key,"description":key.description,"helpUrl":key.help_url,"required":key.required});
        if let Some(example) = key.example {
            metadata["example"] = json!(example);
        }
        metadata
    });
    assert_eq!(
        reference["setup"],
        json!({
            "name":"minimax","base":DEFAULT_BASE_URL,"model":DEFAULT_MODEL,"duration":DEFAULT_DURATION_SECONDS,
            "resolution":DEFAULT_RESOLUTION,"ratio":DEFAULT_RATIO,"timeoutMs":DEFAULT_TIMEOUT.as_millis(),
            "models":MINIMAX_MODELS,"resolutions":MINIMAX_RESOLUTIONS,"ratios":MINIMAX_RATIOS,"keys":keys,
            "supportsUpscale":false,
        })
    );
    let key = SecretValue::new("rust-minimax-video-fixture");
    let default = || MiniMaxVideoConfig {
        base_url: base.clone(),
        ..MiniMaxVideoConfig::default()
    };
    let provider = MiniMaxVideo::new(&key, default()).unwrap();
    assert!(!provider.supports_upscale());
    let max = MiniMaxVideo::new(
        &key,
        MiniMaxVideoConfig {
            default_model: MINIMAX_MODELS[3].to_owned(),
            prompt_expansion: Some(PromptExpansion::Quality),
            ..default()
        },
    )
    .unwrap();
    let jobs = [
        provider
            .generate(Generate {
                prompt: "rust-text",
                ..Generate::default()
            })
            .await
            .unwrap(),
        provider
            .generate(Generate {
                prompt: "rust-portrait",
                resolution: Some("1440x2560"),
                duration_seconds: Some(14.9),
                seed: Some(10),
                generate_audio: Some(false),
                ..Generate::default()
            })
            .await
            .unwrap(),
        max.generate(Generate {
            prompt: "rust-image",
            image: Some(ImageInput::Bytes(&[0xff, 0xd8, 0xff, 0])),
            width: Some(640),
            height: Some(480),
            duration_seconds: Some(5.6),
            ..Generate::default()
        })
        .await
        .unwrap(),
        provider
            .generate(Generate {
                prompt: "rust-public-frame",
                model: Some(MINIMAX_MODELS[1]),
                image: Some(ImageInput::Uri("https://example.invalid/rust-input.png")),
                ..Generate::default()
            })
            .await
            .unwrap(),
    ];
    let mut status = Vec::new();
    for id in [
        jobs[0].id.as_str(),
        "rust/pending",
        "rust/running",
        "rust/failed",
        "rust/epoch",
    ] {
        status.push(provider.status(id).await.unwrap());
    }
    reference["status"][0]["result"]["durationSeconds"] = json!(
        reference["status"][0]["result"]["durationSeconds"]
            .as_f64()
            .unwrap()
    );
    assert_eq!(json!(jobs), reference["jobs"]);
    assert_eq!(json!(status), reference["status"]);
    let mut errors = Vec::new();
    for generate in [
        Generate {
            prompt: "rust-no-retry",
            ..Generate::default()
        },
        Generate {
            prompt: "rust-no-id",
            ..Generate::default()
        },
        Generate {
            prompt: "rust-invalid",
            model: Some("rust-no-such-model"),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-invalid",
            resolution: Some("640x480"),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-invalid",
            resolution: Some("+640x480"),
            ..Generate::default()
        },
        Generate {
            prompt: "rust-invalid",
            duration_seconds: Some(3.4),
            ..Generate::default()
        },
    ] {
        let error = provider
            .generate_with_diagnostics(generate)
            .await
            .err()
            .unwrap();
        let code = match error.http {
            HttpError::Rejected(status) => status,
            HttpError::InvalidRequest => 400,
            _ => panic!("unexpected video error"),
        };
        assert!(!format!("{error:?}").contains("rust-private-fixture-diagnostic"));
        errors.push(json!([code, error.code()]));
    }
    let missing = provider
        .status_with_diagnostics("rust/no-output")
        .await
        .err()
        .unwrap();
    assert_eq!(missing.http, HttpError::Rejected(502));
    errors.push(json!([502, missing.code()]));
    assert_eq!(json!(errors), reference["failures"]);
    let wire = calls.wire.lock().unwrap();
    assert_eq!(wire.len(), 24);
    assert_eq!(wire[..12], wire[12..]);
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
