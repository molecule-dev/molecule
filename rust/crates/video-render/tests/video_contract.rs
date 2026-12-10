use std::{
    path::PathBuf,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use molecule_api_video_render::{
    Effect, Error, LocalRenderer, Message, build_ffmpeg_args, effect_to_filter,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;

fn message() -> Message {
    serde_json::from_value(json!({
        "jobId":"rust-video-test",
        "timeline":{
            "duration":1.0,
            "resolution":{"width":64,"height":48},
            "fps":15,
            "tracks":[{
                "id":"rust-video-track",
                "kind":"video",
                "clips":[{"id":"rust-clip","source":"rust-input.mp4","start":0,"duration":0.8,"sourceStart":0.1}]
            }]
        },
        "options":{"format":"mp4","outputPath":"rust-result.mp4","crf":25}
    })).unwrap()
}

#[test]
fn video_builds_the_typed_node_argv_and_rejects_out_of_range_options() {
    let mut message = message();
    let args = build_ffmpeg_args(&message).unwrap();
    assert_eq!(
        args,
        [
            "-nostdin",
            "-ss",
            "0.1",
            "-t",
            "0.8",
            "-protocol_whitelist",
            "file",
            "-i",
            "rust-input.mp4",
            "-c:v",
            "libx264",
            "-r",
            "15",
            "-s",
            "64x48",
            "-crf",
            "25",
            "-f",
            "mp4",
            "-y",
            "rust-result.mp4"
        ]
    );
    message.options.fps = Some(f64::INFINITY);
    assert_eq!(build_ffmpeg_args(&message), Err(Error::Invalid("fps")));
    message.options.fps = None;
    message.timeline.tracks[0].clips[0].source = "../rust-unrelated.mp4".into();
    assert_eq!(build_ffmpeg_args(&message), Err(Error::UnsafePath));
    assert!(
        serde_json::from_value::<Effect>(
            json!({"id":"rust-invalid","kind":"unknown","start":0,"duration":1})
        )
        .is_err()
    );
    let crop: Effect = serde_json::from_value(json!({
        "id":"rust-crop","kind":"crop","start":0,"duration":1,"params":{"width":50,"height":40,"x":2}
    })).unwrap();
    assert_eq!(effect_to_filter(&crop).unwrap(), "crop=50:40:2:0");
}

#[tokio::test]
#[ignore = "requires a locally installed FFmpeg with libx264"]
async fn video_ffmpeg_renders_local_fixture_and_preserves_completed_output() {
    use molecule_api::queue::{QueueName, QueueProvider};
    use molecule_api_queue::Memory;
    use molecule_api_video_render::jobs::{
        MemoryStore, State, get_render_status, render_video, start_worker,
    };

    let executable = PathBuf::from(std::env::var_os("MOLECULE_TEST_FFMPEG").unwrap());
    let root = tempfile::tempdir().unwrap();
    let media = root.path().join("rust-media");
    let output = root.path().join("rust-out");
    std::fs::create_dir(&media).unwrap();
    std::fs::create_dir(&output).unwrap();
    let input = media.join("rust-input.mp4");
    let status = Command::new(&executable)
        .env_clear()
        .args([
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=64x48:r=15",
            "-t",
            "1",
            "-an",
            "-c:v",
            "libx264",
            "-f",
            "mp4",
            "-y",
        ])
        .arg(&input)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
    let render = Arc::new(
        LocalRenderer::new(executable.clone(), &media, &output, Duration::from_secs(10))
            .await
            .unwrap(),
    );
    let cancellation = CancellationToken::new();
    let mut input = message();
    let ready = render.render(&input, &cancellation).await.unwrap();
    assert_eq!(ready, output.join("rust-result.mp4"));
    let bytes = std::fs::read(&ready).unwrap();
    assert_eq!(&bytes[4..8], b"ftyp");
    let decoded = Command::new(executable)
        .env_clear()
        .args(["-nostdin", "-v", "error", "-i"])
        .arg(&ready)
        .args(["-f", "null", "-"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(decoded.success());
    assert_eq!(
        render.render(&input, &cancellation).await,
        Err(Error::OutputExists)
    );
    assert_eq!(std::fs::read(ready).unwrap(), bytes);
    let absolute = output.join("rust-absolute-result.mp4");
    input.options.output_path = absolute.to_str().unwrap().to_owned();
    let queue = Memory::default();
    let jobs = Arc::new(MemoryStore::default());
    let worker = start_worker(&queue, jobs.clone(), render.clone())
        .await
        .unwrap();
    let queued = render_video(
        &queue,
        jobs.as_ref(),
        input.timeline.clone(),
        input.options.clone(),
    )
    .await
    .unwrap();
    let active = queue
        .queue(QueueName::new(&queued.queue_name).unwrap())
        .await
        .unwrap();
    let completed = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let status = get_render_status(jobs.as_ref(), &queued.job_id)
                .await
                .unwrap();
            if matches!(status.status, State::Completed | State::Failed)
                && active.size().await.unwrap() == 0
            {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    worker.unsubscribe().await;
    assert_eq!(completed.status, State::Completed);
    assert_eq!(completed.progress, Some(1.0));
    assert_eq!(completed.output_url.as_deref(), absolute.to_str());
    assert_eq!(&std::fs::read(&absolute).unwrap()[4..8], b"ftyp");
    input.options.output_path = "rust-cancelled.mp4".into();
    cancellation.cancel();
    assert_eq!(
        render.render(&input, &cancellation).await,
        Err(Error::Cancelled)
    );
    assert!(!output.join("rust-cancelled.mp4").exists());
}

#[tokio::test]
async fn video_queue_roundtrips_the_node_envelope_and_preserves_terminal_states() {
    use molecule_api::queue::{QueueName, QueueProvider, ReceiveOptions};
    use molecule_api_queue::Memory;
    use molecule_api_video_render::jobs::{
        JobError, MemoryStore, State, cancel_render, get_render_status, process_render_job,
        render_video,
    };

    let queue = Memory::default();
    let jobs = MemoryStore::default();
    let mut fixture = message();
    fixture.options.queue_name = Some("rust-video-fixture".into());
    fixture.options.job_id = Some("rust-video-fixture-job".into());
    let first = render_video(
        &queue,
        &jobs,
        fixture.timeline.clone(),
        fixture.options.clone(),
    )
    .await
    .unwrap();
    assert_eq!(first.status, State::Queued);
    assert_eq!(
        get_render_status(&jobs, &first.job_id)
            .await
            .unwrap()
            .status,
        State::Queued
    );
    assert_eq!(
        render_video(&queue, &jobs, fixture.timeline, fixture.options).await,
        Err(JobError::AlreadyExists)
    );

    let handle = queue
        .queue(QueueName::new(&first.queue_name).unwrap())
        .await
        .unwrap();
    let delivery = handle
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .remove(0);
    assert_eq!(delivery.body["jobId"], first.job_id);
    assert_eq!(delivery.body["options"]["codec"], "libx264");
    let envelope: Message = serde_json::from_value(delivery.body.clone()).unwrap();

    let dir = tempfile::tempdir().unwrap();
    let renderer = LocalRenderer::new(
        PathBuf::from("/rust-test/never-spawn-ffmpeg"),
        dir.path(),
        dir.path(),
        Duration::from_secs(1),
    )
    .await
    .unwrap();
    let cancelled = cancel_render(&jobs, &first.job_id).await.unwrap();
    assert_eq!(cancelled.status, State::Cancelled);
    assert!(cancelled.finished_at.is_some());
    assert_eq!(
        process_render_job(&jobs, &renderer, &envelope)
            .await
            .unwrap(),
        cancelled
    );
    delivery.ack().await.unwrap();
    assert_eq!(handle.size().await.unwrap(), 0);
    assert_eq!(
        get_render_status(&jobs, "rust-unknown-job")
            .await
            .unwrap()
            .error
            .as_deref(),
        Some("Unknown jobId")
    );
}
