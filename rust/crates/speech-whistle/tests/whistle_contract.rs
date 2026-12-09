use std::{io::Cursor, path::PathBuf, process::Command, time::Duration};

use futures_util::{StreamExt, stream};
use hound::{SampleFormat, WavSpec, WavWriter};
use molecule_api::ai_speech::{
    AudioStream, SpeechProvider, SpeechRecording, TimestampGranularity, TranscribeParams,
    TranscribeStreamParams, TranscriptionStreamEvent,
};
use molecule_api_ai_speech_whistle::{Config, StreamOptions, Whistle};

fn path(key: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(key).unwrap())
}

fn engine() -> Whistle {
    let assets = path("MOLECULE_TEST_WHISTLE_ASSETS");
    Whistle::new(Config {
        node: path("MOLECULE_TEST_WHISTLE_NODE"),
        glue: assets.join("needle.js"),
        wasm: assets.join("needle.wasm"),
        weights: assets.join("whistle.cact"),
        language: None,
        keywords: None,
        deadline: Duration::from_secs(45),
    })
    .unwrap()
}

fn speech() -> Vec<u8> {
    let audio = Command::new(path("MOLECULE_TEST_FFMPEG"))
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
    audio.stdout
}

#[tokio::test]
#[ignore = "requires pinned Cactus engine, weights, Node, and FFmpeg with flite"]
async fn whistle_live_transcribes_synthetic_speech_with_word_timestamps() {
    let provider = engine();
    let pcm = speech();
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
    for sample in pcm.chunks_exact(2) {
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

#[tokio::test]
#[ignore = "requires pinned Cactus engine, weights, Node, and FFmpeg with flite"]
async fn whistle_live_stream_flushes_split_pcm_and_emits_append_only_transcripts() {
    let provider = engine();
    let mut stalled = provider
        .transcribe_stream(Box::pin(stream::pending()), StreamOptions::default())
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(30), stalled.next())
            .await
            .is_err()
    );
    let mut samples = speech();
    samples.push(0x42);
    let frames = samples
        .chunks(1233)
        .map(|frame| Ok(frame.to_vec()))
        .collect::<Vec<_>>();
    let audio: AudioStream = Box::pin(stream::iter(frames));
    let settings = TranscribeStreamParams {
        language: Some("en-US".into()),
        ..TranscribeStreamParams::default()
    };
    let bonded: &dyn SpeechProvider = &provider;
    assert!(bonded.streaming_append_only());
    let mut events = bonded.transcribe_stream(audio, settings).await.unwrap();
    let mut delta = Vec::new();
    let mut last_partial = None;
    let mut final_text = None;
    while let Some(event) = events.next().await {
        assert!(final_text.is_none());
        match event {
            TranscriptionStreamEvent::Delta { text } => delta.push(text),
            TranscriptionStreamEvent::Partial { text } => {
                assert_ne!(last_partial, Some(text.clone()));
                last_partial = Some(text);
            }
            TranscriptionStreamEvent::Final { text, words: None } => final_text = Some(text),
            _ => panic!("unexpected Whistle stream event"),
        }
    }
    let text = final_text.unwrap();
    assert_eq!(text, delta.join(" "));
    assert!(text.to_lowercase().contains("speech recognition test"));
    let params = TranscribeStreamParams::default();
    let cancellation = params.cancellation.clone();
    let pending: AudioStream = Box::pin(stream::pending());
    let mut cancelled = bonded.transcribe_stream(pending, params).await.unwrap();
    cancellation.cancel();
    assert!(cancelled.next().await.is_none());
    drop(stalled);
}
