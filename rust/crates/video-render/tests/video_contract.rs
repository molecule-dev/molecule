use std::{
    path::PathBuf,
    process::{Command, Stdio},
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
    let render = LocalRenderer::new(executable.clone(), &media, &output, Duration::from_secs(10))
        .await
        .unwrap();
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
    input.options.output_path = "rust-cancelled.mp4".into();
    cancellation.cancel();
    assert_eq!(
        render.render(&input, &cancellation).await,
        Err(Error::Cancelled)
    );
    assert!(!output.join("rust-cancelled.mp4").exists());
}
