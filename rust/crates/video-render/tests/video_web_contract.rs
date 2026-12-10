use std::{path::Path, process::Command, sync::Arc};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use molecule_api::queue::{QueueName, QueueProvider, ReceiveOptions};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_queue::Memory;
use molecule_api_sqlx::{FailureReporter, Sqlite};
use molecule_api_video_render::{
    Message,
    jobs::{DEFAULT_QUEUE_NAME, MemoryStore},
    web::RenderHttp,
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn video_http_confines_inputs_and_matches_the_status_contract() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("rust-media");
    let output = directory.path().join("rust-output");
    std::fs::create_dir(&root).unwrap();
    std::fs::create_dir(&output).unwrap();
    let input = root.join("rust-input.mp4");
    std::fs::write(&input, b"rust-queue-fixture").unwrap();
    let queue = Arc::new(Memory::default());
    let jobs = Arc::new(MemoryStore::default());
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let session_key = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()].concat();
    let auth = Auth::new(database, &session_key, AuthConfig::default())
        .await
        .unwrap();
    let config = RenderHttp::new(queue.clone(), jobs, &root, &output)
        .await
        .unwrap();
    let app = auth.router().merge(config.router(auth));
    let timeline = json!({
        "duration":1,
        "resolution":{"width":64,"height":48},
        "fps":15,
        "tracks":[{
            "id":"rust-track","kind":"video",
            "clips":[{"id":"rust-clip","source":"rust-input.mp4","start":0,"duration":0.8}],
        }]
    });
    let request_body = json!({
        "video":timeline,
        "options":{
            "format":"mp4","fps":10,"crf":25,"outputPath":"/rust-ignored.mp4",
            "jobId":"rust-ignored-job","queueName":"rust-ignored-queue","allowRemoteSources":true,
        }
    });
    assert_eq!(
        request(&app, "POST", "/render/video", None, &request_body)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let (status, account) = request(
        &app,
        "POST",
        "/users",
        None,
        &json!({"username":format!("rust-{}",Uuid::new_v4()),"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let token = Some(account["accessToken"].as_str().unwrap());
    let missing = "/render/jobs/rust-unknown-video";
    let mut missing_responses = Vec::new();
    for method in ["GET", "DELETE", "GET"] {
        let response = request(&app, method, missing, token, &Value::Null).await;
        assert_eq!(
            response,
            (
                StatusCode::NOT_FOUND,
                json!({"status":"failed","error":"Unknown jobId"}),
            )
        );
        missing_responses.push(json!([response.0.as_u16(), response.1]));
    }
    let mut rejected = Vec::new();
    for (source, expected) in [
        ("../rust-outside.mp4", "must not contain '..' segments"),
        (
            "https://example.invalid/rust-video.mp4",
            "must be a path inside the media root, not a URL",
        ),
        (
            "rust-absent.mp4",
            "must be an existing file inside the media root",
        ),
    ] {
        let mut invalid = request_body.clone();
        invalid["video"]["tracks"][0]["clips"][0]["source"] = json!(source);
        let response = request(&app, "POST", "/render/video", token, &invalid).await;
        assert_eq!(
            response,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":format!("track[rust-track].clip[rust-clip].source {expected}")})
            )
        );
        rejected.push(json!([response.0.as_u16(), response.1]));
    }
    #[cfg(unix)]
    {
        let unrelated = directory.path().join("rust-outside.mp4");
        std::fs::write(&unrelated, b"rust-external-fixture").unwrap();
        std::os::unix::fs::symlink(unrelated, root.join("rust-link.mp4")).unwrap();
        let mut linked = request_body.clone();
        linked["video"]["tracks"][0]["clips"][0]["source"] = json!("rust-link.mp4");
        assert_eq!(
            request(&app, "POST", "/render/video", token, &linked).await,
            (
                StatusCode::BAD_REQUEST,
                json!({
                    "error":"track[rust-track].clip[rust-clip].source must resolve to a file inside the media root"
                })
            )
        );
    }
    let (enqueue_status, ticket) =
        request(&app, "POST", "/render/video", token, &request_body).await;
    assert_eq!(enqueue_status, StatusCode::ACCEPTED);
    assert_eq!(ticket["status"], "queued");
    assert_eq!(ticket["queueName"], DEFAULT_QUEUE_NAME);
    let id = ticket["jobId"].as_str().unwrap();
    assert!(id.strip_prefix("vrj_").is_some_and(
        |digits| digits.len() == 16 && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
    ));
    let handle = queue
        .queue(QueueName::new(DEFAULT_QUEUE_NAME).unwrap())
        .await
        .unwrap();
    let delivery = handle
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .remove(0);
    let envelope: Message = serde_json::from_value(delivery.body.clone()).unwrap();
    assert_eq!(envelope.job_id, id);
    assert_eq!(
        &envelope.timeline.tracks[0].clips[0].source,
        input.to_str().unwrap()
    );
    assert!(!envelope.options.allow_remote_sources);
    assert_eq!(envelope.options.fps, Some(10.0));
    assert_eq!(envelope.options.crf, Some(25.0));
    let path = Path::new(&envelope.options.output_path);
    assert_eq!(path.parent(), Some(output.as_path()));
    assert_eq!(path.extension().unwrap(), "mp4");
    assert!(Uuid::parse_str(path.file_stem().unwrap().to_str().unwrap()).is_ok());
    delivery.ack().await.unwrap();
    let path = format!("/render/jobs/{id}");
    let (created, other) = request(
        &app,
        "POST",
        "/users",
        None,
        &json!({"username":format!("rust-{}",Uuid::new_v4()),"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(created, StatusCode::CREATED);
    for method in ["GET", "DELETE"] {
        let other_token = other["accessToken"].as_str();
        assert!(other_token.is_some());
        assert_eq!(
            request(&app, method, &path, other_token, &Value::Null).await,
            (
                StatusCode::NOT_FOUND,
                json!({"status":"failed","error":"Unknown jobId"})
            )
        );
    }
    let queued = request(&app, "GET", &path, token, &Value::Null).await;
    assert_eq!(queued, (StatusCode::OK, json!({"status":"queued"})));
    let (status, cancelled) = request(&app, "DELETE", &path, token, &Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cancelled["status"], "cancelled");
    let finished = cancelled["finishedAt"].as_str().unwrap();
    assert_eq!(finished.len(), 24);
    let persisted = request(&app, "GET", &path, token, &Value::Null).await;
    assert_eq!(persisted, (StatusCode::OK, cancelled.clone()));
    if let Some(module) = std::env::var_os("MOLECULE_TEST_VIDEO_RENDER_JS_MODULE") {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/video-web-reference.mjs");
        let node = Command::new("node")
            .arg(script)
            .arg(module)
            .arg(&root)
            .arg(&output)
            .arg(request_body.to_string())
            .output()
            .expect("launch published video render reference");
        assert!(
            node.status.success(),
            "published video reference failed: {}",
            String::from_utf8_lossy(&node.stderr)
        );
        let mut reference: Value = serde_json::from_slice(&node.stdout).unwrap();
        for index in [3, 4] {
            reference["proof"][index] = json!(reference["proof"][index].as_f64().unwrap());
        }
        assert_eq!(
            reference,
            json!({
                "missing": missing_responses,
                "rejected": rejected,
                "enqueue": [enqueue_status.as_u16(),ticket["status"],ticket["queueName"]],
                "queued": [queued.0.as_u16(),queued.1],
                "cancel": [status.as_u16(),cancelled["status"],finished.len()],
                "persists": persisted.1["status"] == cancelled["status"],
                "proof": [
                    envelope.timeline.tracks[0].clips[0].source,envelope.options.codec,
                    envelope.options.format,envelope.options.fps,envelope.options.crf,
                    envelope.options.allow_remote_sources,
                ],
            })
        );
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    payload: &Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(payload.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 32 * 1024).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}
