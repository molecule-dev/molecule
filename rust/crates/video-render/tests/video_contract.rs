use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use molecule_api::queue::{Queue, QueueError, QueueFuture, QueueName, QueueProvider};
use molecule_api_video_render::{
    Codec, DEFAULT_RENDER_TIMEOUT, Effect, Error, Format, LocalRenderer, Message, VideoRenderer,
    build_ffmpeg_args, effect_to_filter, has_traversal_segment, parse_ffmpeg_progress_seconds,
    resolve_ffmpeg_binary, validate_path, validate_timeline,
};
use serde_json::json;
use tokio::sync::watch;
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

#[tokio::test]
async fn video_covers_all_effects_codecs_progress_parser_and_mock_worker_lifecycle() {
    use molecule_api_queue::Memory;
    use molecule_api_video_render::jobs::{
        JobError, JobStore, MemoryStore, State, cancel_render, get_render_status,
        process_render_job, render_video, start_worker_on,
    };

    assert_eq!(DEFAULT_RENDER_TIMEOUT, Duration::from_secs(600));
    assert!(Error::ToolUnavailable.to_string().contains("FFMPEG_PATH"));
    assert_eq!(
        resolve_ffmpeg_binary(Some(Path::new("/opt/bin/ffmpeg"))),
        Some(PathBuf::from("/opt/bin/ffmpeg"))
    );
    assert!(has_traversal_segment("a/../b.mp4"));
    assert!(has_traversal_segment(r"a\..\b.mp4"));
    assert!(!has_traversal_segment("a/b..c/clip_12:30.mp4"));
    assert!(validate_path("clip_12:30.mp4").is_ok());
    assert_eq!(validate_path("-flag.mp4"), Err(Error::UnsafePath));

    // All 6 effect kinds, explicit `"params": null`, and `-0.0` normalization.
    let fade_in: Effect = serde_json::from_value(json!({
        "id": "e1", "kind": "fade-in", "start": -0.0, "duration": 1.5, "params": null
    }))
    .unwrap();
    assert_eq!(effect_to_filter(&fade_in).unwrap(), "fade=t=in:st=0:d=1.5");
    let fade_out: Effect = serde_json::from_value(json!({
        "id": "e2", "kind": "fade-out", "start": 2, "duration": 0.5
    }))
    .unwrap();
    assert_eq!(
        effect_to_filter(&fade_out).unwrap(),
        "fade=t=out:st=2:d=0.5"
    );
    let crossfade: Effect = serde_json::from_value(json!({
        "id": "e3", "kind": "crossfade", "start": 1, "duration": 1
    }))
    .unwrap();
    assert_eq!(effect_to_filter(&crossfade).unwrap(), "fade=t=in:st=1:d=1");
    let scale: Effect = serde_json::from_value(json!({
        "id": "e4", "kind": "scale", "start": 0, "duration": 1, "params": {"width": 1280, "height": 720}
    }))
    .unwrap();
    assert_eq!(effect_to_filter(&scale).unwrap(), "scale=1280:720");
    let volume: Effect = serde_json::from_value(json!({
        "id": "e5", "kind": "volume", "start": 0, "duration": 1, "params": {"level": 0.5}
    }))
    .unwrap();
    assert_eq!(effect_to_filter(&volume).unwrap(), "volume=0.5");

    // WebM default codec, all 5 codecs, remote protocol whitelist, and `-0.0` normalization in argv.
    let mut webm_msg = message();
    webm_msg.options.format = Format::Webm;
    webm_msg.options.allow_remote_sources = true;
    webm_msg.options.crf = Some(-0.0);
    webm_msg.timeline.tracks[0].effects = vec![fade_in, scale];
    validate_timeline(&webm_msg.timeline).unwrap();
    let webm_args = build_ffmpeg_args(&webm_msg).unwrap();
    assert!(webm_args.contains(&"libvpx-vp9".to_owned()));
    assert!(webm_args.contains(&"file,http,https,tcp,tls,crypto".to_owned()));
    assert!(webm_args.contains(&"fade=t=in:st=0:d=1.5,scale=1280:720".to_owned()));
    assert!(!webm_args.iter().any(|arg| arg == "-0"));
    for (codec, expected) in [
        (Codec::LibX264, "libx264"),
        (Codec::LibX265, "libx265"),
        (Codec::LibVpx, "libvpx"),
        (Codec::LibVpxVp9, "libvpx-vp9"),
        (Codec::LibAomAv1, "libaom-av1"),
    ] {
        assert_eq!(codec.as_str(), expected);
    }

    // parse_ffmpeg_progress_seconds returns the LAST valid time=HH:MM:SS(.frac) timestamp.
    assert_eq!(parse_ffmpeg_progress_seconds("no timestamp here"), None);
    assert_eq!(
        parse_ffmpeg_progress_seconds(
            "frame=12 time=00:00:01.25 bitrate=100k\nframe=48 time=01:02:03.50 speed=2x"
        ),
        Some(3600.0 + 120.0 + 3.5)
    );

    // Injectable mock VideoRenderer covers queued, unseeded, failed, timeout, cancel, and worker.
    enum Mode {
        Succeed,
        Fail(Error),
        WaitCancel,
    }
    struct MockRenderer {
        mode: Mode,
        output: PathBuf,
    }
    #[async_trait]
    impl VideoRenderer for MockRenderer {
        async fn render_with_progress(
            &self,
            _message: &Message,
            cancellation: &CancellationToken,
            progress: Option<&watch::Sender<f64>>,
        ) -> Result<PathBuf, Error> {
            if let Some(tx) = progress {
                let _ = tx.send(0.5);
            }
            match self.mode {
                Mode::Succeed => Ok(self.output.clone()),
                Mode::Fail(err) => Err(err),
                Mode::WaitCancel => {
                    cancellation.cancelled().await;
                    Err(Error::Cancelled)
                }
            }
        }
    }

    let store = Arc::new(MemoryStore::default());
    let mut msg = message();

    // Unseeded job (not pre-seeded in store) transitions directly to Rendering -> Completed.
    msg.job_id = "unseeded-job".into();
    let ok_renderer = MockRenderer {
        mode: Mode::Succeed,
        output: PathBuf::from("/tmp/out.mp4"),
    };
    let done = process_render_job(store.as_ref(), &ok_renderer, &msg)
        .await
        .unwrap();
    assert_eq!(done.status, State::Completed);
    assert_eq!(done.progress, Some(1.0));
    assert_eq!(done.output_url.as_deref(), Some("/tmp/out.mp4"));
    assert!(done.started_at.is_some() && done.finished_at.is_some());

    // Failure & timeout transitions.
    msg.job_id = "timeout-job".into();
    let timeout_renderer = MockRenderer {
        mode: Mode::Fail(Error::TimedOut),
        output: PathBuf::new(),
    };
    let failed = process_render_job(store.as_ref(), &timeout_renderer, &msg)
        .await
        .unwrap();
    assert_eq!(failed.status, State::Failed);
    assert!(
        failed
            .error
            .as_deref()
            .is_some_and(|e| e.contains("timed out"))
    );

    // Mid-render cancellation stops renderer and preserves Cancelled state.
    msg.job_id = "cancel-mid-render".into();
    let wait_renderer = Arc::new(MockRenderer {
        mode: Mode::WaitCancel,
        output: PathBuf::new(),
    });
    let store_bg = Arc::clone(&store);
    let msg_bg = msg.clone();
    let render_task = tokio::spawn(async move {
        process_render_job(store_bg.as_ref(), wait_renderer.as_ref(), &msg_bg).await
    });
    for _ in 0..40 {
        if store
            .get("cancel-mid-render")
            .await
            .unwrap()
            .is_some_and(|s| s.status == State::Rendering)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let cancelled = cancel_render(store.as_ref(), "cancel-mid-render")
        .await
        .unwrap();
    assert_eq!(cancelled.status, State::Cancelled);
    let final_status = render_task.await.unwrap().unwrap();
    assert_eq!(final_status.status, State::Cancelled);

    // Queue-send failure rolls back (deletes) the initial store entry so the ID can be reused.
    struct FailingQueueProvider;
    struct FailingQueue(QueueName);
    impl Queue for FailingQueue {
        fn name(&self) -> &QueueName {
            &self.0
        }
        fn send(&self, _: molecule_api::queue::Message) -> QueueFuture<'_, String> {
            Box::pin(async { Err(QueueError::Unavailable) })
        }
        fn receive(
            &self,
            _: molecule_api::queue::ReceiveOptions,
        ) -> QueueFuture<'_, Vec<molecule_api::queue::Delivery>> {
            Box::pin(async { Err(QueueError::Unavailable) })
        }
        fn size(&self) -> QueueFuture<'_, usize> {
            Box::pin(async { Ok(0) })
        }
        fn purge(&self) -> QueueFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }
    }
    impl QueueProvider for FailingQueueProvider {
        fn queue(&self, name: QueueName) -> QueueFuture<'_, Arc<dyn Queue>> {
            Box::pin(async move { Ok(Arc::new(FailingQueue(name)) as Arc<dyn Queue>) })
        }
        fn list_queues(&self) -> QueueFuture<'_, Vec<QueueName>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn delete_queue(&self, _: QueueName) -> QueueFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }
        fn ping(&self) -> QueueFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }
        fn close(&self) -> QueueFuture<'_, ()> {
            Box::pin(async { Ok(()) })
        }
    }
    let mut rollback_msg = message();
    rollback_msg.options.job_id = Some("rollback-job".into());
    assert_eq!(
        render_video(
            &FailingQueueProvider,
            store.as_ref(),
            rollback_msg.timeline.clone(),
            rollback_msg.options.clone()
        )
        .await,
        Err(JobError::QueueUnavailable)
    );
    assert!(store.get("rollback-job").await.unwrap().is_none());

    // start_worker_on consumes a custom queue name end-to-end with a fake ffmpeg script
    // and supports a local filename containing a colon (`clip_12:30.mp4`).
    let dir = tempfile::tempdir().unwrap();
    let media = dir.path().join("media");
    let output = dir.path().join("out");
    std::fs::create_dir(&media).unwrap();
    std::fs::create_dir(&output).unwrap();
    std::fs::write(media.join("clip_12:30.mp4"), b"fake-video-bytes").unwrap();
    let fake_ffmpeg = dir.path().join("fake-ffmpeg.sh");
    std::fs::write(
        &fake_ffmpeg,
        "#!/bin/sh\nout=\"\"\nfor arg in \"$@\"; do out=\"$arg\"; done\nprintf 'out_time_us=500000\\n'\nprintf 'FTYP_FAKE_MP4' > \"$out\"\n",
    )
    .unwrap();
    let mut perms = std::fs::metadata(&fake_ffmpeg).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&fake_ffmpeg, perms).unwrap();

    let local = Arc::new(
        LocalRenderer::new(fake_ffmpeg, &media, &output, Duration::from_secs(10))
            .await
            .unwrap(),
    );
    let queue = Memory::default();
    let custom_queue = "custom-video-queue";
    let worker = start_worker_on(
        &queue,
        custom_queue,
        Arc::clone(&store) as Arc<dyn JobStore>,
        local,
    )
    .await
    .unwrap();
    let mut custom_msg = message();
    custom_msg.timeline.tracks[0].clips[0].source = "clip_12:30.mp4".into();
    custom_msg.options.queue_name = Some(custom_queue.into());
    custom_msg.options.job_id = Some("custom-q-job".into());
    let ticket = render_video(
        &queue,
        store.as_ref(),
        custom_msg.timeline,
        custom_msg.options,
    )
    .await
    .unwrap();
    assert_eq!(ticket.queue_name, custom_queue);
    let finished = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let st = get_render_status(store.as_ref(), "custom-q-job")
                .await
                .unwrap();
            if st.status == State::Completed {
                break st;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    worker.unsubscribe().await;
    assert_eq!(finished.progress, Some(1.0));
    assert_eq!(
        std::fs::read(output.join("rust-result.mp4")).unwrap(),
        b"FTYP_FAKE_MP4"
    );
}
