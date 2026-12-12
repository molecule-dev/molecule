use std::{num::NonZeroUsize, path::Path, process::Command, sync::Arc, time::Duration};

use async_trait::async_trait;
use molecule_api_utilities::animation::{
    AnimationDocument, AnimationRunner, JobError, RenderError, RenderJobStatus, RenderOptions,
    RenderQueue, RenderResult, ResolvedRenderOptions,
};
use serde_json::json;
use tokio::{
    sync::{Semaphore, mpsc},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

fn doc() -> AnimationDocument {
    AnimationDocument {
        width: 32.0,
        height: 24.0,
        duration: 1.0,
        fps: Some(2.0),
        background: None,
        layers: Vec::new(),
    }
}

fn job(id: &str) -> RenderOptions {
    RenderOptions {
        job_id: Some(id.to_owned()),
        ..RenderOptions::default()
    }
}

struct ControlledRunner {
    started: mpsc::UnboundedSender<String>,
    gate: Semaphore,
}

#[async_trait]
impl AnimationRunner for ControlledRunner {
    async fn run(
        &self,
        _document: &AnimationDocument,
        options: &ResolvedRenderOptions,
        _cancellation: &CancellationToken,
        progress: &mut (dyn FnMut(f64) + Send),
    ) -> Result<RenderResult, RenderError> {
        let id = options.job_id.as_ref().unwrap();
        self.started.send(id.clone()).unwrap();
        if id == "rust-panic" {
            panic!("synthetic render panic");
        }
        progress(1.0);
        self.gate.acquire().await.unwrap().forget();
        Ok(RenderResult {
            buffer: id.as_bytes().to_vec(),
            content_type: "application/json",
            extension: "json",
            frame_count: options.total_frames,
        })
    }
}

async fn started(events: &mut mpsc::UnboundedReceiver<String>, name: &str) {
    let observed = timeout(Duration::from_secs(5), events.recv())
        .await
        .unwrap();
    assert_eq!(observed.as_deref(), Some(name));
}

#[tokio::test]
async fn animation_queue_preserves_slot_order_and_cancelled_job_identity() {
    let (send, mut events) = mpsc::unbounded_channel();
    let runner = Arc::new(ControlledRunner {
        started: send,
        gate: Semaphore::new(0),
    });
    let queue = RenderQueue::new(
        runner.clone(),
        NonZeroUsize::MIN,
        NonZeroUsize::new(3).unwrap(),
    )
    .unwrap();
    let first = queue.submit(doc(), job("rust-first")).unwrap();
    let second = queue.submit(doc(), job("rust-second")).unwrap();
    let third = queue.submit(doc(), job("rust-third")).unwrap();
    assert_eq!(
        queue.submit(doc(), job("rust-third")).err(),
        Some(JobError::DuplicateId)
    );
    assert_eq!(
        queue.submit(doc(), job("rust-extra")).err(),
        Some(JobError::CapacityReached)
    );
    assert_eq!(
        queue.snapshot(&second.id).unwrap().status,
        RenderJobStatus::Queued
    );
    started(&mut events, "rust-first").await;
    assert_eq!(
        Some(queue.snapshot(&first.id).unwrap().frames_rendered),
        Some(1.0)
    );
    assert!(queue.cancel(&second.id));
    assert_eq!(
        second.done().await.unwrap_err(),
        JobError::Render(RenderError::Cancelled)
    );
    assert!(queue.cancel(&first.id));
    assert!(!queue.forget(&first.id));
    assert_eq!(
        first.done().await.unwrap_err(),
        JobError::Render(RenderError::Cancelled)
    );
    assert!(events.try_recv().is_err());

    runner.gate.add_permits(1);
    started(&mut events, "rust-third").await;
    assert_eq!(
        queue.snapshot("rust-first").unwrap().status,
        RenderJobStatus::Cancelled
    );
    assert!(queue.forget("rust-first"));
    let reused = queue.submit(doc(), job("rust-first")).unwrap();
    assert_eq!(
        queue.snapshot(&reused.id).unwrap().status,
        RenderJobStatus::Queued
    );
    runner.gate.add_permits(1);
    let third_buffer = timeout(Duration::from_secs(5), third.done())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(third_buffer.buffer, b"rust-third");
    started(&mut events, "rust-first").await;
    runner.gate.add_permits(1);
    let outcome = timeout(Duration::from_secs(5), reused.done())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.buffer, b"rust-first");
    let status = queue.snapshot("rust-first").unwrap();
    assert_eq!(status.status, RenderJobStatus::Complete);
    assert_eq!(Some(status.frames_rendered), Some(2.0));
    assert_eq!(status.content_type, Some("application/json"));
    assert!(Arc::ptr_eq(&outcome, &queue.result("rust-first").unwrap()));
    assert!(!queue.cancel("rust-first"));
}

#[tokio::test]
async fn animation_queue_recovers_a_slot_after_a_failed_worker() {
    let (send, mut events) = mpsc::unbounded_channel();
    let runner = Arc::new(ControlledRunner {
        started: send,
        gate: Semaphore::new(1),
    });
    let queue = RenderQueue::new(runner, NonZeroUsize::MIN, NonZeroUsize::new(2).unwrap()).unwrap();
    let broken = queue.submit(doc(), job("rust-panic")).unwrap();
    let next = queue.submit(doc(), job("rust-next")).unwrap();
    started(&mut events, "rust-panic").await;
    let result = timeout(Duration::from_secs(5), broken.done())
        .await
        .unwrap();
    assert_eq!(result.unwrap_err(), JobError::RuntimeUnavailable);
    assert_eq!(
        queue.snapshot("rust-panic").unwrap().status,
        RenderJobStatus::Failed
    );
    started(&mut events, "rust-next").await;
    let result = timeout(Duration::from_secs(5), next.done())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.buffer, b"rust-next");
}

#[tokio::test]
#[ignore = "requires the pinned published animation renderer"]
async fn animation_queue_matches_published_snapshots_and_results() {
    let module = std::env::var_os("MOLECULE_TEST_ANIMATION_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/animation-queue-reference.mjs");
    let (send, mut events) = mpsc::unbounded_channel();
    let runner = Arc::new(ControlledRunner {
        started: send,
        gate: Semaphore::new(0),
    });
    let queue = RenderQueue::new(
        runner.clone(),
        NonZeroUsize::MIN,
        NonZeroUsize::new(2).unwrap(),
    )
    .unwrap();
    let first = queue.submit(doc(), job("rust-first")).unwrap();
    let second = queue.submit(doc(), job("rust-second")).unwrap();
    started(&mut events, &first.id).await;
    let pending = [
        queue.snapshot(&first.id).unwrap(),
        queue.snapshot(&second.id).unwrap(),
    ];
    assert!(queue.cancel(&second.id));
    assert_eq!(
        second.done().await.unwrap_err(),
        JobError::Render(RenderError::Cancelled)
    );
    runner.gate.add_permits(1);
    let result = timeout(Duration::from_secs(5), first.done())
        .await
        .unwrap()
        .unwrap();
    let actual = json!({
        "pending": pending,
        "completed": [queue.snapshot("rust-first").unwrap(), queue.snapshot("rust-second").unwrap()],
        "buffer": result.buffer,
        "retained": queue.result("rust-first").unwrap().buffer,
    });
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(module)
        .arg(actual.to_string())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published synthetic animation queue failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}
