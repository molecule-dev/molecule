use std::{io::Cursor, path::PathBuf, process::Command, time::Duration};

use hound::{SampleFormat, WavSpec, WavWriter};
use molecule_api::ai_speech::{
    SpeechProvider, SpeechRecording, TimestampGranularity, TranscribeParams,
};
use molecule_api_ai_speech_whistle::{Config, Whistle};

#[tokio::test]
#[ignore = "requires pinned Cactus engine, weights, Node, and FFmpeg with flite"]
async fn whistle_live_transcribes_synthetic_speech_with_word_timestamps() {
    let setting = |key| PathBuf::from(std::env::var_os(key).unwrap());
    let assets = setting("MOLECULE_TEST_WHISTLE_ASSETS");
    let provider = Whistle::new(Config {
        node: setting("MOLECULE_TEST_WHISTLE_NODE"),
        glue: assets.join("needle.js"),
        wasm: assets.join("needle.wasm"),
        weights: assets.join("whistle.cact"),
        language: None,
        keywords: None,
        deadline: Duration::from_secs(45),
    })
    .unwrap();
    let audio = Command::new(setting("MOLECULE_TEST_FFMPEG"))
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "flite=text=hello world this is a speech recognition test:voice=slt",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-f",
            "s16le",
            "pipe:1",
        ])
        .output()
        .unwrap();
    assert!(audio.status.success());
    let mut bytes = Vec::new();
    let mut wav = WavWriter::new(
        Cursor::new(&mut bytes),
        WavSpec {
            channels: 1,
            sample_rate: 16_000,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        },
    )
    .unwrap();
    for sample in audio.stdout.chunks_exact(2) {
        wav.write_sample(i16::from_le_bytes([sample[0], sample[1]]))
            .unwrap();
    }
    wav.finalize().unwrap();

    let result = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: bytes,
                ..SpeechRecording::default()
            },
            language: Some("en-US".into()),
            timestamp_granularity: Some(TimestampGranularity::Both),
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(result.language.as_deref(), Some("en"));
    assert!(
        result
            .text
            .to_lowercase()
            .contains("speech recognition test")
    );
    assert!(result.duration.unwrap() > 1.0);
    let segments = result.segments.unwrap();
    assert_eq!(segments.len(), 1);
    assert_eq!(segments[0].start, 0.0);
    let words = result.words.unwrap();
    assert!(words.len() >= 6);
    assert!(
        words
            .windows(2)
            .all(|words| words[0].start <= words[1].start)
    );
    assert!(words.iter().all(|word| word.start <= word.end));
}
