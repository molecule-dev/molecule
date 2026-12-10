use std::{num::NonZeroUsize, path::Path, process::Command, sync::Arc, time::Duration};

use async_trait::async_trait;
use http::{Response, StatusCode, header};
use molecule_api_utilities::animation::{
    AnimationDocument, AnimationHandlers, AnimationRunner, AnimationValidator, RenderError,
    RenderOptions, RenderQueue, RenderResult, ResolvedRenderOptions, StandardRunner,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

struct Validator;

#[async_trait]
impl AnimationValidator for Validator {
    async fn validate(
        &self,
        _document: &AnimationDocument,
        options: &RenderOptions,
    ) -> Result<(), String> {
        if options.job_id.as_deref() == Some("rust-denied") {
            return Err("Synthetic animation rejected".to_owned());
        }
        Ok(())
    }
}

struct Hold;

#[async_trait]
impl AnimationRunner for Hold {
    async fn run(
        &self,
        _document: &AnimationDocument,
        _options: &ResolvedRenderOptions,
        cancellation: &CancellationToken,
        _progress: &mut (dyn FnMut(f64) + Send),
    ) -> Result<RenderResult, RenderError> {
        cancellation.cancelled().await;
        Err(RenderError::Cancelled)
    }
}

fn doc() -> Value {
    json!({"width": 32, "height": 24, "duration": 1.5, "fps": 2, "layers":[]})
}

fn cases() -> Vec<Value> {
    vec![
        Value::Null,
        json!({}),
        json!({"doc":{}}),
        json!({"doc":{"layers":[],"width":"32","height":24,"duration":1}}),
        json!({"doc":{"layers":[],"width":32,"height":24,"duration":0}}),
        json!({"doc":doc(),"options":{"format":"invalid"}}),
        json!({"doc":{"layers":[],"width":32,"height":24,"duration":1,"fps":null}}),
        json!({"doc":{"layers":[{"id":"rust-layer","kind":"rect","shape":{},"transform":{"x":null}}],"width":32,"height":24,"duration":1}}),
        json!({"doc": doc(), "options":{"jobId": 1}}),
        json!({"doc": doc(), "options":{"fps": 0}}),
        json!({"doc": doc(), "options":{"jobId": "rust-denied"}}),
    ]
}

fn observed(response: Response<Vec<u8>>) -> Value {
    let disposition = response.headers().get(header::CONTENT_DISPOSITION);
    if disposition.is_some() {
        assert_eq!(
            response.headers()[header::CONTENT_LENGTH].to_str().unwrap(),
            response.body().len().to_string()
        );
    }
    json!({
        "status":response.status().as_u16(),
        "contentType":response.headers()[header::CONTENT_TYPE].to_str().unwrap(),
        "disposition":disposition.map(|value| value.to_str().unwrap()),
        "body":serde_json::from_slice::<Value>(response.body()).unwrap(),
    })
}

async fn finished(queue: &RenderQueue, id: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while queue.result(id).is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn animation_handlers_commit_valid_jobs_and_distinguish_cancel_outcomes() {
    let queue = RenderQueue::new(Arc::new(Hold), NonZeroUsize::MIN, NonZeroUsize::MIN).unwrap();
    let handlers = AnimationHandlers::new(queue);
    let submit = handlers
        .submit(&json!({"doc":doc(),"options":{"jobId":"rust-active"}}))
        .await;
    assert_eq!(submit.status(), StatusCode::ACCEPTED);
    assert_eq!(observed(submit)["body"]["status"], "rendering");
    for (id, status) in [
        (None, 400),
        (Some("rust-missing"), 404),
        (Some("rust-active"), 200),
    ] {
        assert_eq!(handlers.cancel(id).status().as_u16(), status);
    }
    assert_eq!(
        observed(handlers.status(Some("rust-active"), Some("1")))["body"]["status"],
        "cancelled"
    );
    assert_eq!(
        handlers.cancel(Some("rust-active")).status(),
        StatusCode::CONFLICT
    );
}

#[tokio::test]
#[ignore = "requires the pinned published animation renderer"]
async fn animation_handlers_match_published_http_responses() {
    let queue = RenderQueue::new(
        Arc::new(StandardRunner::default()),
        NonZeroUsize::MIN,
        NonZeroUsize::MIN,
    )
    .unwrap();
    let handlers = AnimationHandlers::new(queue.clone()).with_validator(Arc::new(Validator));
    let invalid = cases();
    let mut actual = Vec::new();
    for body in &invalid {
        actual.push(observed(handlers.submit(body).await));
    }
    let valid = json!({"document":doc(),"options":{"jobId":"rust/unsafe"}});
    actual.push(observed(handlers.submit(&valid).await));
    finished(&queue, "rust/unsafe").await;
    actual.extend([
        observed(handlers.status(None, None)),
        observed(handlers.status(Some("rust-missing"), None)),
        observed(handlers.status(Some("rust/unsafe"), None)),
        observed(handlers.status(Some("rust/unsafe"), Some("1"))),
        observed(handlers.cancel(Some("rust/unsafe"))),
    ]);
    let module = std::env::var_os("MOLECULE_TEST_ANIMATION_JS_MODULE").unwrap();
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/animation-handler-reference.mjs");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(json!({"invalid":invalid,"valid":valid,"actual":actual}).to_string())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published animation HTTP fixture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
