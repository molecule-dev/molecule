use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use molecule_api::queue::{QueueName, QueueProvider, ReceiveOptions};
use molecule_api_audio_render::{
    Error, Format, Mixdown, Options, Session,
    jobs::{AudioJobs, Cancellation, MemoryStore, RenderStatus},
};
use molecule_api_queue::{Memory, MemoryOptions};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[tokio::test]
async fn audio_render_rejects_bad_filters_paths_and_cancelled_jobs_before_starting_ffmpeg() {
    let directory = tempfile::tempdir().unwrap();
    let rendered = tempfile::tempdir().unwrap();
    let processor = Mixdown::new(
        PathBuf::from("rust-never-start-ffmpeg"),
        directory.path(),
        rendered.path(),
        Duration::from_secs(1),
    )
    .await
    .unwrap();
    let options = wav();
    let token = CancellationToken::new();
    let outside = fixture("../rust-outside.wav", "rust-channel");
    let output = Path::new("rust-mix.wav");
    assert_eq!(
        processor.render(&outside, &options, output, &token).await,
        Err(Error::UnsafePath)
    );
    let invalid_id = fixture("rust-voice.wav", "rust channel");
    assert_eq!(
        processor
            .render(&invalid_id, &options, output, &token)
            .await,
        Err(Error::InvalidSession)
    );
    let mut invalid_effect = fixture("rust-voice.wav", "rust-channel");
    invalid_effect.channels[0].effects[0].params.insert(
        "gain".into(),
        molecule_api_audio_render::Parameter::Text("invalid-value".into()),
    );
    assert_eq!(
        processor
            .render(&invalid_effect, &options, output, &token)
            .await,
        Err(Error::InvalidSession)
    );
    assert_eq!(
        processor
            .render(&outside, &options, Path::new("../rust-out.wav"), &token)
            .await,
        Err(Error::UnsafePath)
    );
    #[cfg(unix)]
    {
        let outside_audio = rendered.path().join("rust-outside.wav");
        std::fs::write(&outside_audio, [0, 1, 2]).unwrap();
        std::os::unix::fs::symlink(outside_audio, directory.path().join("rust-link.wav")).unwrap();
        assert_eq!(
            processor
                .render(
                    &fixture("rust-link.wav", "rust-channel"),
                    &options,
                    output,
                    &token
                )
                .await,
            Err(Error::UnsafePath)
        );
    }
    token.cancel();
    assert_eq!(
        processor.render(&outside, &options, output, &token).await,
        Err(Error::Cancelled)
    );
    assert!(!rendered.path().join(output).exists());
}

#[tokio::test]
async fn audio_render_queues_a_confined_envelope_and_preserves_preflight_cancellation() {
    let media = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    std::fs::write(media.path().join("rust-source.wav"), wave()).unwrap();
    let renderer = Arc::new(
        Mixdown::new(
            PathBuf::from("rust-never-start-ffmpeg"),
            media.path(),
            output.path(),
            Duration::from_secs(2),
        )
        .await
        .unwrap(),
    );
    let providers = Arc::new(Memory::new(MemoryOptions::default()));
    let name = QueueName::new(format!("rust-audio-{}", Uuid::new_v4())).unwrap();
    let jobs = AudioJobs::new(
        providers.clone(),
        Arc::new(MemoryStore::default()),
        renderer,
        name.clone(),
    );
    let job = jobs
        .enqueue(fixture("rust-source.wav", "rust-channel"), wav())
        .await
        .unwrap();
    assert_eq!(job.status, RenderStatus::Queued);
    assert!(
        job.output_path
            .starts_with(output.path().canonicalize().unwrap())
    );
    let queue = providers.queue(name).await.unwrap();
    let delivery = queue
        .receive(ReceiveOptions::default())
        .await
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(delivery.id, job.id.to_string());
    assert_eq!(delivery.body["jobId"], json!(job.id));
    assert_eq!(delivery.body["format"], "wav");
    assert_eq!(delivery.body["outputPath"], json!(job.output_path));
    assert!(matches!(
        jobs.cancel(job.id).await.unwrap(),
        Cancellation::Cancelled(_)
    ));
    assert_eq!(
        jobs.process(job.id).await.unwrap().unwrap().status,
        RenderStatus::Cancelled
    );
    assert!(matches!(
        jobs.cancel(job.id).await.unwrap(),
        Cancellation::Finished(RenderStatus::Cancelled)
    ));
    assert!(matches!(
        jobs.cancel(Uuid::new_v4()).await.unwrap(),
        Cancellation::Missing
    ));
    assert!(!job.output_path.exists());
    delivery.ack().await.unwrap();
}

#[tokio::test]
async fn audio_render_routes_enqueue_inspect_and_cancel_without_accepting_output_overrides() {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use molecule_api_audio_render::routes::AudioRenderRoutes;
    use tower::ServiceExt;

    let media = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    std::fs::write(media.path().join("rust-source.wav"), wave()).unwrap();
    let renderer = Arc::new(
        Mixdown::new(
            PathBuf::from("rust-never-start-ffmpeg"),
            media.path(),
            output.path(),
            Duration::from_secs(2),
        )
        .await
        .unwrap(),
    );
    let provider = Arc::new(Memory::new(MemoryOptions::default()));
    let name = QueueName::new(format!("rust-audio-{}", Uuid::new_v4())).unwrap();
    let jobs = Arc::new(AudioJobs::new(
        provider,
        Arc::new(MemoryStore::default()),
        renderer,
        name.clone(),
    ));
    let app = AudioRenderRoutes::new(jobs).router();
    let run = |method: &str, path: &str, body: serde_json::Value| {
        let app = app.clone();
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            (
                status,
                serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            )
        }
    };
    for (body, message) in [
        (json!([]), "Request body must be a JSON object"),
        (
            json!({}),
            "Request body must include `session` (an AudioSession object)",
        ),
        (json!({"session":{}}), "session.channels must be an array"),
        (
            json!({"session":{"channels":[]},"options":{"format":"opus"}}),
            "options.format must be one of: wav, mp3, flac",
        ),
    ] {
        assert_eq!(
            run("POST", "/render/audio", body).await,
            (StatusCode::BAD_REQUEST, json!({"error":message}))
        );
    }
    let (code, job) = run(
        "POST",
        "/render/audio",
        json!({
            "session":fixture("rust-source.wav","rust-channel"),
            "options":{"format":"wav","outputPath":"rust-ignored.wav","queueName":"rust-ignored"}
        }),
    )
    .await;
    assert_eq!(code, StatusCode::ACCEPTED);
    assert_eq!(job["status"], "queued");
    assert_eq!(job["queueName"], name.as_str());
    assert_eq!(job["format"], "wav");
    assert!(job.get("session").is_none());
    let id = job["id"].as_str().unwrap();
    assert_eq!(
        Path::new(job["outputPath"].as_str().unwrap())
            .file_name()
            .unwrap(),
        format!("{id}.wav").as_str()
    );
    let path = format!("/render/jobs/{id}");
    assert_eq!(
        run("GET", &path, serde_json::Value::Null).await,
        (StatusCode::OK, job)
    );
    let (code, cancelled) = run("DELETE", &path, serde_json::Value::Null).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(cancelled["status"], "cancelled");
    assert!(cancelled["finishedAt"].is_string());
    assert_eq!(
        run("DELETE", &path, serde_json::Value::Null).await,
        (
            StatusCode::CONFLICT,
            json!({"error":"Job already cancelled"})
        )
    );
    assert_eq!(
        run("GET", "/render/jobs/rust-unknown", serde_json::Value::Null).await,
        (StatusCode::NOT_FOUND, json!({"error":"Job not found"}))
    );
}

#[tokio::test]
#[ignore = "requires the published audio render package"]
async fn audio_http_validation_matches_published_optional_wire_fields() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use molecule_api_audio_render::routes::{AudioRenderRoutes, Validator};
    use tower::ServiceExt;

    struct ObserveAcceptedBody;

    #[async_trait::async_trait]
    impl Validator for ObserveAcceptedBody {
        async fn check(&self, _session: &Session, options: &Options) -> Result<(), String> {
            Err(format!(
                "rust-audio-validator {} {}",
                options.sample_rate, options.channels
            ))
        }
    }

    let module = std::env::var("MOLECULE_TEST_AUDIO_RENDER_JS_MODULE")
        .expect("configure the published audio renderer");
    let root = tempfile::Builder::new()
        .prefix("rust-audio-")
        .tempdir()
        .unwrap();
    std::fs::write(root.path().join("rust-source.wav"), wave()).unwrap();
    let renderer = Arc::new(
        Mixdown::new(
            PathBuf::from("rust-never-start-ffmpeg"),
            root.path(),
            root.path(),
            Duration::from_secs(2),
        )
        .await
        .unwrap(),
    );
    let jobs = Arc::new(AudioJobs::new(
        Arc::new(Memory::new(MemoryOptions::default())),
        Arc::new(MemoryStore::default()),
        renderer,
        QueueName::new("rust-audio-validation").unwrap(),
    ));
    let app = AudioRenderRoutes::new(jobs)
        .with_validator(Arc::new(ObserveAcceptedBody))
        .router();
    let base = json!({
        "duration":0.5,
        "channels":[{"id":"rust-track","clips":[{
            "audioUrl":"rust-source.wav","startTime":0,"duration":0.5
        }]}]
    });
    let mut cases = vec![
        (
            "typed integer options",
            json!({"session":base,"options":{"sampleRate":16000,"channels":2}}),
        ),
        (
            "integral decimal options",
            json!({"session":base,"options":{"sampleRate":16000.0,"channels":2.0}}),
        ),
        (
            "null options use defaults",
            json!({"session":base,"options":null}),
        ),
        (
            "null sample rate",
            json!({"session":base,"options":{"sampleRate":null}}),
        ),
        (
            "string options sample rate",
            json!({"session":base,"options":{"sampleRate":"16000"}}),
        ),
        (
            "unknown format",
            json!({"session":base,"options":{"format":"unavailable"}}),
        ),
    ];
    for (label, pointer, field) in [
        ("null master volume", "/session", "masterVolume"),
        ("null channel label", "/session/channels/0", "label"),
        ("null channel pan", "/session/channels/0", "pan"),
        ("null channel volume", "/session/channels/0", "volume"),
        ("null clip ID", "/session/channels/0/clips/0", "id"),
        (
            "null clip offset",
            "/session/channels/0/clips/0",
            "sourceOffset",
        ),
    ] {
        let mut request = json!({"session":base});
        request.pointer_mut(pointer).unwrap()[field] = serde_json::Value::Null;
        cases.push((label, request));
    }
    let input = root.path().join("rust-requests.json");
    std::fs::write(&input, serde_json::to_vec(&cases).unwrap()).unwrap();
    let reference =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/audio-http-reference.mjs");
    let result = tokio::process::Command::new("node")
        .arg(reference)
        .arg(module)
        .arg(root.path())
        .arg(input)
        .output()
        .await
        .unwrap();
    assert!(
        result.status.success(),
        "published audio validation failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let published: Vec<serde_json::Value> = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(published.len(), cases.len());
    for ((label, body), expected) in cases.into_iter().zip(published) {
        let response = app
            .clone()
            .oneshot(
                Request::post("/render/audio")
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), 1024).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json!({"status":status,"body":json}), expected, "{label}");
    }
}

#[tokio::test]
#[ignore = "requires an installed FFmpeg and uses an isolated memory queue"]
async fn audio_render_live_worker_completes_a_bonded_queue_delivery() {
    let media = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    std::fs::write(media.path().join("rust-source.wav"), wave()).unwrap();
    let renderer = Arc::new(
        Mixdown::new(
            PathBuf::from(
                std::env::var_os("MOLECULE_TEST_FFMPEG").unwrap_or_else(|| "ffmpeg".into()),
            ),
            media.path(),
            output.path(),
            Duration::from_secs(10),
        )
        .await
        .unwrap(),
    );
    let queue = Arc::new(Memory::new(MemoryOptions::default()));
    let name = QueueName::new(format!("rust-audio-{}", Uuid::new_v4())).unwrap();
    let jobs = Arc::new(AudioJobs::new(
        queue,
        Arc::new(MemoryStore::default()),
        renderer,
        name,
    ));
    let worker = jobs.start_worker(ReceiveOptions::default()).await.unwrap();
    let job = jobs
        .enqueue(fixture("rust-source.wav", "rust-channel"), wav())
        .await
        .unwrap();
    let finished = tokio::time::timeout(Duration::from_secs(12), async {
        loop {
            let status = jobs.status(job.id).await.unwrap().unwrap();
            if matches!(
                status.status,
                RenderStatus::Completed | RenderStatus::Failed
            ) {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(finished.status, RenderStatus::Completed);
    assert!(finished.started_at.is_some() && finished.finished_at.is_some());
    assert!(
        std::fs::read(finished.output_path)
            .unwrap()
            .starts_with(b"RIFF")
    );
    worker.unsubscribe().await;
}

#[tokio::test]
#[ignore = "requires an installed FFmpeg with WAV codecs"]
async fn audio_render_live_mixes_synthetic_pcm_with_timeline_pan_and_atomic_output() {
    let sources = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let processor = Mixdown::new(
        PathBuf::from("ffmpeg"),
        sources.path(),
        output.path(),
        Duration::from_secs(15),
    )
    .await
    .unwrap();
    let path = sources.path().join("rust-source.wav");
    std::fs::write(path, wave()).unwrap();
    let options = wav();
    let token = CancellationToken::new();
    let session = fixture("rust-source.wav", "rust-component");
    let result = processor
        .render(&session, &options, Path::new("rust-mix.wav"), &token)
        .await
        .unwrap();
    let audio = std::fs::read(&result).unwrap();
    let frames = frames(&audio);
    assert_eq!(frames.len(), 8000);
    assert!(frames[..1800].iter().all(|samples| *samples == (0, 0)));
    assert!(
        frames[2300..3900]
            .iter()
            .any(|samples| samples.0.unsigned_abs() > 1000)
    );
    assert!(frames[2300..3900].iter().all(|samples| samples.1 == 0));
    assert!(frames[6200..].iter().all(|samples| *samples == (0, 0)));
    let silent = Session {
        channels: Vec::new(),
        duration: 0.5,
        master_volume: None,
    };
    let result = processor
        .render(&silent, &options, Path::new("rust-silence.wav"), &token)
        .await
        .unwrap();
    assert!(
        frames_of_file(&result)
            .iter()
            .all(|samples| *samples == (0, 0))
    );
    assert_eq!(
        processor
            .render(&session, &options, Path::new("rust-mix.wav"), &token)
            .await,
        Err(Error::OutputExists)
    );
    assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 2);
}

#[tokio::test]
#[ignore = "requires FFmpeg and the published audio render package"]
async fn audio_render_matches_published_ffmpeg_pcm_frames() {
    let module = std::env::var("MOLECULE_TEST_AUDIO_RENDER_JS_MODULE")
        .expect("configure the published audio renderer");
    let ffmpeg = std::env::var_os("MOLECULE_TEST_FFMPEG").unwrap_or_else(|| "ffmpeg".into());
    let root = tempfile::Builder::new()
        .prefix("rust-audio-")
        .tempdir()
        .unwrap();
    let input = root.path().join("rust-stereo.wav");
    std::fs::write(&input, wave_with_channels(2)).unwrap();
    let processor = Mixdown::new(
        PathBuf::from(&ffmpeg),
        root.path(),
        root.path(),
        Duration::from_secs(15),
    )
    .await
    .unwrap();
    let token = CancellationToken::new();
    let options = wav();
    let track = json!({
        "id":"rust-left","volume":0.9,"pan":-0.25,
        "effects":[{"kind":"gain","params":{"gain":1.1}}],
        "clips":[{"audioUrl":input,"startTime":0,"duration":0.5}]
    });
    let second = json!({
        "id":"rust-right","volume":0.7,"pan":0.3,
        "clips":[{"audioUrl":input,"startTime":0.125,"duration":0.375,"sourceOffset":0.05}]
    });
    for (name, session, count) in [
        (
            "rust-silence",
            json!({"duration":0.125,"channels":[]}),
            2000,
        ),
        (
            "rust-single",
            json!({"duration":0.5,"channels":[track]}),
            8000,
        ),
        (
            "rust-overlap",
            json!({"duration":0.5,"masterVolume":0.8,"channels":[track,second]}),
            8000,
        ),
    ] {
        let request = root.path().join(format!("{name}-options.json"));
        std::fs::write(
            &request,
            serde_json::to_vec(&json!({"session":session,"options":options})).unwrap(),
        )
        .unwrap();
        let native = processor
            .render(
                &serde_json::from_value(session).unwrap(),
                &options,
                Path::new(&format!("{name}-native.wav")),
                &token,
            )
            .await
            .unwrap();
        let reference =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/audio-pcm-reference.mjs");
        let reference_file = root.path().join(format!("{name}-published.wav"));
        let result = tokio::process::Command::new("node")
            .args([reference.as_os_str(), module.as_ref(), ffmpeg.as_ref()])
            .arg(request)
            .arg(&reference_file)
            .output()
            .await
            .unwrap();
        assert!(
            result.status.success(),
            "published FFmpeg failed on {name}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        let native = frames_of_file(&native);
        let published = frames_of_file(&reference_file);
        assert_eq!(native.len(), count, "{name} Rust frame count");
        assert_eq!(published.len(), count, "{name} published frame count");
        assert!(
            native == published,
            "first different {name} PCM frame: {:?}",
            native
                .iter()
                .zip(published)
                .position(|(left, right)| *left != right)
        );
    }
}

fn wav() -> Options {
    Options {
        format: Format::Wav,
        sample_rate: 16_000,
        ..Options::default()
    }
}

fn fixture(path: &str, channel: &str) -> Session {
    serde_json::from_value(json!({
        "duration":0.5,"masterVolume":0.8,"channels":[{
            "id":channel,"volume":0.9,"pan":-1.0,"effects":[{"kind":"gain","params":{"gain":1.1}}],
            "clips":[{"audioUrl":path,"startTime":0.125,"duration":0.25,"sourceOffset":0.05}]
        }]
    }))
    .unwrap()
}

fn wave() -> Vec<u8> {
    wave_with_channels(1)
}

fn wave_with_channels(channels: u16) -> Vec<u8> {
    let count = 8000u32;
    let sample_rate = 16_000u32;
    let frame_bytes = channels * 2;
    let mut wave = Vec::new();
    wave.extend(b"RIFF");
    wave.extend((36 + count * u32::from(frame_bytes)).to_le_bytes());
    wave.extend(b"WAVEfmt ");
    wave.extend(16u32.to_le_bytes());
    wave.extend(1u16.to_le_bytes());
    wave.extend(channels.to_le_bytes());
    wave.extend(sample_rate.to_le_bytes());
    wave.extend((sample_rate * u32::from(frame_bytes)).to_le_bytes());
    wave.extend(frame_bytes.to_le_bytes());
    wave.extend(16u16.to_le_bytes());
    wave.extend(b"data");
    wave.extend((count * u32::from(frame_bytes)).to_le_bytes());
    for index in 0..count {
        let sample = ((f64::from(index) * 440.0 * std::f64::consts::TAU / f64::from(sample_rate))
            .sin()
            * 8000.0) as i16;
        wave.extend(sample.to_le_bytes());
        if channels == 2 {
            wave.extend((-sample / 2).to_le_bytes());
        }
    }
    wave
}

fn frames_of_file(path: &Path) -> Vec<(i16, i16)> {
    frames(&std::fs::read(path).unwrap())
}

fn frames(audio: &[u8]) -> Vec<(i16, i16)> {
    assert_eq!(&audio[..4], b"RIFF");
    let mut position = 12;
    while position + 8 <= audio.len() {
        let size =
            u32::from_le_bytes(audio[position + 4..position + 8].try_into().unwrap()) as usize;
        if &audio[position..position + 4] == b"data" {
            return audio[position + 8..position + 8 + size]
                .chunks_exact(4)
                .map(|frame| {
                    (
                        i16::from_le_bytes(frame[..2].try_into().unwrap()),
                        i16::from_le_bytes(frame[2..].try_into().unwrap()),
                    )
                })
                .collect();
        }
        position += 8 + size + size % 2;
    }
    panic!("rendered WAV is missing the sample chunk");
}
