use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use molecule_api_audio_render::{Error, Format, Mixdown, Options, Session};
use serde_json::json;
use tokio_util::sync::CancellationToken;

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
    let count = 8000u32;
    let sample_rate = 16_000u32;
    let mut wave = Vec::new();
    wave.extend(b"RIFF");
    wave.extend((36 + count * 2).to_le_bytes());
    wave.extend(b"WAVEfmt ");
    wave.extend(16u32.to_le_bytes());
    wave.extend(1u16.to_le_bytes());
    wave.extend(1u16.to_le_bytes());
    wave.extend(sample_rate.to_le_bytes());
    wave.extend((sample_rate * 2).to_le_bytes());
    wave.extend(2u16.to_le_bytes());
    wave.extend(16u16.to_le_bytes());
    wave.extend(b"data");
    wave.extend((count * 2).to_le_bytes());
    for index in 0..count {
        let sample = ((f64::from(index) * 440.0 * std::f64::consts::TAU / f64::from(sample_rate))
            .sin()
            * 8000.0) as i16;
        wave.extend(sample.to_le_bytes());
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
