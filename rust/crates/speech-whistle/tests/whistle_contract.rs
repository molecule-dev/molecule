use std::{io::Cursor, path::PathBuf, time::Duration};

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

// 16 kHz, mono signed PCM synthesized with the FFmpeg 7.1.5 flite filter:
// ffmpeg -f lavfi -i 'flite=text=hello world this is a speech recognition test:voice=slt' \
//   -ar 16000 -ac 1 -f s16le rust-synthetic-speech.pcm
const SPEECH: &[u8] = include_bytes!("fixtures/rust-synthetic-speech.pcm");

#[tokio::test]
#[ignore = "requires pinned Cactus engine, weights, and Node"]
async fn whistle_live_transcribes_synthetic_speech_with_word_timestamps() {
    let provider = engine();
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
    for sample in SPEECH.chunks_exact(2) {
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
#[ignore = "requires pinned Cactus engine, weights, and Node"]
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
    let mut samples = SPEECH.to_vec();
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

fn find_node() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join("node"))
        .find(|path| path.is_absolute() && path.is_file())
}

fn build_raw_wav(
    audio_format: u16,
    channels: u16,
    sample_rate: u32,
    bits_per_sample: u16,
    data: &[u8],
) -> Vec<u8> {
    let bytes_per_sample = u32::from(bits_per_sample / 8);
    let data_bytes = data.len() as u32;
    let mut out = Vec::with_capacity(44 + data.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&audio_format.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(
        &(sample_rate
            .saturating_mul(u32::from(channels))
            .saturating_mul(bytes_per_sample))
        .to_le_bytes(),
    );
    out.extend_from_slice(&(channels * (bits_per_sample / 8)).to_le_bytes());
    out.extend_from_slice(&bits_per_sample.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    out.extend_from_slice(data);
    out
}

#[test]
fn whistle_wav_decoder_and_block_resampler_match_typescript_contract() {
    use molecule_api_ai_speech_whistle::{
        FloatBlockResampler, WHISTLE_SAMPLE_RATE, WhistleWavErrorCode, decode_wav_to_mono_16k,
    };

    // 16-bit mono 16 kHz
    let pcm16: Vec<u8> = [16384i16, -32768, 0, 8192]
        .into_iter()
        .flat_map(i16::to_le_bytes)
        .collect();
    let wav16 = build_raw_wav(1, 1, 16_000, 16, &pcm16);
    let decoded = decode_wav_to_mono_16k(&wav16).unwrap();
    assert_eq!(decoded.sample_rate, WHISTLE_SAMPLE_RATE);
    assert_eq!(decoded.source_sample_rate, 16_000);
    assert_eq!(decoded.samples, vec![0.5, -1.0, 0.0, 0.25]);

    // 8-bit unsigned + 32-bit float
    let wav8 = build_raw_wav(1, 1, 16_000, 8, &[192, 0]);
    let d8 = decode_wav_to_mono_16k(&wav8).unwrap();
    assert!((d8.samples[0] - 0.5).abs() < 1e-4);
    assert!((d8.samples[1] + 1.0).abs() < 1e-4);

    let float_bytes: Vec<u8> = [0.123f32, -0.987]
        .into_iter()
        .flat_map(f32::to_le_bytes)
        .collect();
    let wav_f32 = build_raw_wav(3, 1, 16_000, 32, &float_bytes);
    let df = decode_wav_to_mono_16k(&wav_f32).unwrap();
    assert!((df.samples[0] - 0.123).abs() < 1e-6);
    assert!((df.samples[1] + 0.987).abs() < 1e-6);

    // Typed error classifications
    assert_eq!(
        decode_wav_to_mono_16k(&[1, 2, 3, 4]).unwrap_err().code,
        WhistleWavErrorCode::NotWav
    );
    assert_eq!(
        decode_wav_to_mono_16k(&wav16[..36]).unwrap_err().code,
        WhistleWavErrorCode::Truncated
    );
    let mulaw = build_raw_wav(0x0007, 1, 8_000, 8, &[0; 8]);
    let mulaw_err = decode_wav_to_mono_16k(&mulaw).unwrap_err();
    assert_eq!(mulaw_err.code, WhistleWavErrorCode::UnsupportedFormat);
    assert!(mulaw_err.message.contains("μ-law"));

    // Rejects sample rates outside 4000..=384000 Hz
    let too_low = build_raw_wav(1, 1, 2_000, 16, &pcm16);
    assert_eq!(
        decode_wav_to_mono_16k(&too_low).unwrap_err().code,
        WhistleWavErrorCode::UnsupportedFormat
    );
    let hostile_rate = build_raw_wav(1, 1, u32::MAX, 16, &pcm16);
    assert_eq!(
        decode_wav_to_mono_16k(&hostile_rate).unwrap_err().code,
        WhistleWavErrorCode::UnsupportedFormat
    );

    // Hostile 0xFFFFFFF8 chunk size advances without looping forever
    let mut hostile = wav16.clone();
    hostile.extend_from_slice(b"JUNK");
    hostile.extend_from_slice(&0xffff_fff8u32.to_le_bytes());
    assert_eq!(decode_wav_to_mono_16k(&hostile).unwrap().samples.len(), 4);

    // FloatBlockResampler: validation, flush continuity at non-integer ratio, mid-stream alignment
    assert!(FloatBlockResampler::new(0.0, 16_000.0, 100).is_err());
    assert!(FloatBlockResampler::new(16_000.0, f64::NAN, 100).is_err());
    assert!(FloatBlockResampler::new(16_000.0, 16_000.0, 0).is_err());

    let input: Vec<f32> = (0..4000).map(|i| i as f32 / 4000.0).collect();
    let mut continuous = FloatBlockResampler::new(44_100.0, 16_000.0, 100).unwrap();
    let mut flat_continuous: Vec<f32> = continuous.push(&input).into_iter().flatten().collect();
    if let Some(tail) = continuous.flush() {
        flat_continuous.extend(tail);
    }

    for split_at in [100usize, 111, 1500, 2003, 3000] {
        let mut split = FloatBlockResampler::new(44_100.0, 16_000.0, 100).unwrap();
        let mut joined: Vec<f32> = split
            .push(&input[..split_at])
            .into_iter()
            .flatten()
            .collect();
        if let Some(mid) = split.flush() {
            joined.extend(mid);
        }
        joined.extend(split.push(&input[split_at..]).into_iter().flatten());
        if let Some(end) = split.flush() {
            joined.extend(end);
        }
        assert_eq!(joined.len(), flat_continuous.len());
        for (a, b) in joined.iter().zip(&flat_continuous) {
            assert!((a - b).abs() < 1e-6);
        }
    }

    // Mid-stream boundary without flush (44100 -> 16000 at 274 samples)
    let ramp: Vec<f32> = (0..800).map(|i| (i + 1) as f32 / 1000.0).collect();
    let mut c2 = FloatBlockResampler::new(44_100.0, 16_000.0, 100).unwrap();
    let mut flat2: Vec<f32> = c2.push(&ramp).into_iter().flatten().collect();
    if let Some(t) = c2.flush() {
        flat2.extend(t);
    }
    let mut s2 = FloatBlockResampler::new(44_100.0, 16_000.0, 100).unwrap();
    let mut joined2: Vec<f32> = s2.push(&ramp[..274]).into_iter().flatten().collect();
    joined2.extend(s2.push(&ramp[274..]).into_iter().flatten());
    if let Some(t) = s2.flush() {
        joined2.extend(t);
    }
    assert_eq!(joined2.len(), flat2.len());
    for (a, b) in joined2.iter().zip(&flat2) {
        assert!((a - b).abs() < 1e-6);
    }
}

#[tokio::test]
async fn whistle_provider_contract_transcribes_windows_streams_and_registers_secrets() {
    use molecule_api::{http::HttpError, secrets::Definitions};
    use molecule_api_ai_speech_whistle::{
        WHISTLE_LANGUAGES, WHISTLE_SAMPLE_RATE, normalize_keywords,
    };

    assert_eq!(
        WHISTLE_LANGUAGES,
        ["en", "de", "fr", "es", "it", "nl", "pl"]
    );
    assert_eq!(
        normalize_keywords(&["Acme", "vialoh"]).as_deref(),
        Some("Acme\nvialoh")
    );
    assert_eq!(normalize_keywords(&[]), None);

    let definitions = Definitions::default();
    Whistle::register_secrets(&definitions);
    for key in [
        "WHISTLE_ENGINE_URL",
        "WHISTLE_WEIGHTS_URL",
        "NEEDLE_WHISTLE_WEIGHTS",
        "NEEDLE_ENGINE_PATH",
        "NEEDLE_WASM_PATH",
    ] {
        let def = definitions
            .get(key)
            .expect("Whistle secret definition registered");
        assert!(!def.required);
    }

    let Some(node) = find_node() else {
        return;
    };
    let dir =
        std::env::temp_dir().join(format!("molecule-whistle-contract-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let glue = dir.join("needle.js");
    let wasm = dir.join("needle.wasm");
    let weights = dir.join("whistle.cact");
    // Classic Emscripten-style glue (non-ESM) to verify evaluateGlue fallback in worker.mjs!
    std::fs::write(
        &glue,
        r#"
var createNeedle = async function () {
  var bump = 16;
  var lastJson = '';
  var windowIdx = 0;
  var streamIdx = 0;
  var mod = {
    HEAPU8: new Uint8Array(64 * 1024 * 1024),
    _malloc: function (n) { var p = bump; bump += n; return p; },
    _free: function () {},
    _needle_load: function () { return 0; },
    _needle_models: function () { return 2; },
    _needle_last_error: function () { return 0; },
    UTF8ToString: function () { return lastJson; },
    ccall: function (name, _rt, _at, args) {
      if (name === 'needle_transcribe') {
        windowIdx += 1;
        var lang = args[2] || 'en';
        var kw = args[3];
        var wantWords = args[4];
        if (kw === 'SILENCE_MODE') {
          lastJson = JSON.stringify({ text: '', language: '' });
          return 1;
        }
        var txt = 'chunk ' + windowIdx + (kw ? ' ' + kw : '');
        var out = { text: ' ' + txt + ' ', language: lang };
        if (wantWords) {
          out.words = [{ word: 'chunk' + windowIdx, start: 0.0, end: 0.5 }];
        }
        lastJson = JSON.stringify(out);
        return 1;
      }
      if (name === 'needle_stream_transcribe_process') {
        streamIdx += 1;
        if (streamIdx === 1) {
          lastJson = JSON.stringify({ text: '', pending: 'Hello' });
        } else if (streamIdx === 2) {
          lastJson = JSON.stringify({ text: 'Hello world', pending: 'Hello' });
        } else {
          lastJson = JSON.stringify({ text: '', pending: 'Hello' });
        }
        return 1;
      }
      if (name === 'needle_stream_transcribe_stop') {
        lastJson = JSON.stringify({ text: 'done', pending: '' });
        return 1;
      }
      return -1;
    }
  };
  return mod;
};
"#,
    )
    .unwrap();
    std::fs::write(&wasm, [0u8; 32]).unwrap();
    std::fs::write(&weights, [1u8, 2, 3, 4]).unwrap();

    let provider = Whistle::new(Config {
        node,
        glue,
        wasm,
        weights,
        language: None,
        keywords: None,
        deadline: Duration::from_secs(15),
    })
    .unwrap();

    assert_eq!(provider.name(), "whistle");
    assert!(provider.streaming_append_only());

    // Unsupported language rejected before worker spawn
    let wav1s = build_raw_wav(1, 1, WHISTLE_SAMPLE_RATE, 16, &vec![0u8; 32_000]);
    assert_eq!(
        provider
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: wav1s.clone(),
                    ..SpeechRecording::default()
                },
                language: Some("pt".into()),
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // Non-WAV rejected
    assert_eq!(
        provider
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: vec![1, 2, 3],
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // Silence returns empty text and language: None
    let silence = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s.clone(),
                prompt: Some("SILENCE_MODE".into()),
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(silence.text, "");
    assert_eq!(silence.language, None);
    assert!(silence.segments.is_none());

    // 61s audio splits into 3 windows (0s, 30s, 60s) with corrected offsets & BCP-47 language
    let wav61s = build_raw_wav(
        1,
        1,
        WHISTLE_SAMPLE_RATE,
        16,
        &vec![0u8; 61 * WHISTLE_SAMPLE_RATE as usize * 2],
    );
    let multi = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav61s,
                prompt: Some("Acme".into()),
                ..SpeechRecording::default()
            },
            language: Some("de-DE".into()),
            timestamp_granularity: Some(TimestampGranularity::Word),
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(multi.language.as_deref(), Some("de"));
    assert_eq!(multi.text, "chunk 1 Acme chunk 2 Acme chunk 3 Acme");
    let segs = multi.segments.unwrap();
    assert_eq!(segs.len(), 3);
    assert_eq!(
        segs.iter().map(|s| s.start).collect::<Vec<_>>(),
        vec![0.0, 30.0, 60.0]
    );
    let words = multi.words.unwrap();
    assert_eq!(
        words.iter().map(|w| w.start).collect::<Vec<_>>(),
        vec![0.0, 30.0, 60.0]
    );

    // Streaming: odd-byte chunk splitting, deduped partials, delta + stop tail + final
    let pcm = vec![0u8; 2 * WHISTLE_SAMPLE_RATE as usize * 2 + 1];
    let frames: Vec<_> = pcm.chunks(3333).map(|c| Ok(c.to_vec())).collect();
    let bonded: &dyn SpeechProvider = &provider;
    let mut events = bonded
        .transcribe_stream(
            Box::pin(stream::iter(frames)),
            TranscribeStreamParams::default(),
        )
        .await
        .unwrap();
    let mut collected = Vec::new();
    while let Some(ev) = events.next().await {
        match ev {
            TranscriptionStreamEvent::Partial { text } => collected.push(("partial", text)),
            TranscriptionStreamEvent::Delta { text } => collected.push(("delta", text)),
            TranscriptionStreamEvent::Final { text, words: None } => {
                collected.push(("final", text))
            }
            _ => panic!("unexpected Whistle stream event"),
        }
    }
    assert_eq!(
        collected,
        vec![
            ("partial", "Hello".into()),
            ("delta", "Hello world".into()),
            ("delta", "done".into()),
            ("final", "Hello world done".into()),
        ]
    );

    // Invalid sample rate (0) rejected up front
    assert!(
        provider
            .transcribe_stream(
                Box::pin(stream::empty()),
                StreamOptions {
                    sample_rate: 0,
                    ..StreamOptions::default()
                }
            )
            .is_err()
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn whistle_contract_covers_defaults_serialization_cancellation_and_engine_failures() {
    use molecule_api::{
        ai_speech::{DiarizeParams, SpeechParams},
        http::HttpError,
    };
    use molecule_api_ai_speech_whistle::{
        WHISTLE_SAMPLE_RATE, WhistleEngineError, WhistleEngineErrorCode, create_provider,
        resolve_language,
    };

    // Language resolver + typed WhistleEngineError metadata.
    assert_eq!(resolve_language(None), Ok(None));
    assert_eq!(resolve_language(Some("")), Ok(None));
    assert_eq!(resolve_language(Some("FR-ca")), Ok(Some("fr".into())));
    assert_eq!(resolve_language(Some("ja")), Err(HttpError::InvalidRequest));
    let eng_err = WhistleEngineError::new(
        WhistleEngineErrorCode::DownloadFailed,
        "remote fetch unavailable",
    );
    assert_eq!(eng_err.code.as_str(), "download-failed");
    assert_eq!(WhistleEngineErrorCode::LoadFailed.as_str(), "load-failed");
    assert_eq!(
        WhistleEngineErrorCode::TranscribeFailed.as_str(),
        "transcribe-failed"
    );
    assert_eq!(
        WhistleEngineErrorCode::StreamFailed.as_str(),
        "stream-failed"
    );
    assert_eq!(eng_err.to_string(), "remote fetch unavailable");

    let Some(node) = find_node() else {
        return;
    };
    let dir =
        std::env::temp_dir().join(format!("molecule-whistle-defaults-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let glue = dir.join("needle.js");
    let wasm = dir.join("needle.wasm");
    let weights = dir.join("whistle.cact");
    let trace_file = dir.join("stream-trace.log");
    let fail_flag = dir.join("fail-mode.txt");

    let glue_src = format!(
        r#"
import {{ appendFileSync, existsSync, readFileSync }} from 'node:fs';
export default async function createNeedle() {{
  let bump = 16;
  let lastJson = '';
  const modeFile = {fail_flag};
  const traceFile = {trace_file};
  const mode = () => (existsSync(modeFile) ? readFileSync(modeFile, 'utf8').trim() : '');
  return {{
    HEAPU8: new Uint8Array(64 * 1024 * 1024),
    _malloc(n) {{
      if (mode() === 'malloc') return 0;
      const p = bump;
      bump += n;
      return p;
    }},
    _free() {{}},
    _needle_load() {{ return mode() === 'load' ? -1 : 0; }},
    _needle_models() {{ return mode() === 'models' ? 0 : 2; }},
    _needle_last_error() {{ return 0; }},
    UTF8ToString() {{ return lastJson; }},
    ccall(name, _rt, _at, args) {{
      if (mode() === 'ccall') return -1;
      if (name === 'needle_transcribe') {{
        const lang = args[2] || 'auto';
        const kw = args[3] || 'none';
        lastJson = JSON.stringify({{ text: lang + ':' + kw, language: lang === 'auto' ? 'en' : lang }});
        return 1;
      }}
      if (name === 'needle_stream_transcribe_process') {{
        const kw = args[3] || 'none';
        appendFileSync(traceFile, 'process:' + kw + '\n');
        lastJson = JSON.stringify({{ text: kw, pending: '' }});
        return 1;
      }}
      if (name === 'needle_stream_transcribe_stop') {{
        appendFileSync(traceFile, 'stop\n');
        lastJson = JSON.stringify({{ text: '', pending: '' }});
        return 1;
      }}
      return -1;
    }},
  }};
}}
"#,
        fail_flag = serde_json::to_string(fail_flag.to_str().unwrap()).unwrap(),
        trace_file = serde_json::to_string(trace_file.to_str().unwrap()).unwrap(),
    );
    std::fs::write(dir.join("package.json"), r#"{"type":"module"}"#).unwrap();
    std::fs::write(&glue, glue_src).unwrap();
    std::fs::write(&wasm, [0u8; 32]).unwrap();
    std::fs::write(&weights, [1u8, 2, 3, 4]).unwrap();

    // create_provider validates defaults and exposes Config.
    let provider = create_provider(Config {
        node: node.clone(),
        glue: glue.clone(),
        wasm: wasm.clone(),
        weights: weights.clone(),
        language: Some("es-ES".into()),
        keywords: Some("DefaultTerm".into()),
        deadline: Duration::from_secs(15),
    })
    .unwrap();
    assert_eq!(provider.config().language.as_deref(), Some("es"));
    assert_eq!(provider.config().keywords.as_deref(), Some("DefaultTerm"));

    // STT-only refusals match SpeechProvider contract.
    let bonded: &dyn SpeechProvider = &provider;
    assert_eq!(
        bonded.synthesize(&SpeechParams::default()).await.err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        bonded.stream(&SpeechParams::default()).await.err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        bonded.list_voices().await.err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        bonded.translate(&SpeechRecording::default()).await.err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        bonded.diarize(&DiarizeParams::default()).await.err(),
        Some(HttpError::InvalidRequest)
    );
    assert_eq!(
        bonded
            .transcribe_stream(
                Box::pin(stream::empty()),
                TranscribeStreamParams {
                    diarize: Some(true),
                    ..Default::default()
                },
            )
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // Config defaults flow into transcribe(), and per-call options override them.
    let wav1s = build_raw_wav(1, 1, WHISTLE_SAMPLE_RATE, 16, &vec![0u8; 32_000]);
    let defaulted = bonded
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s.clone(),
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(defaulted.language.as_deref(), Some("es"));
    assert_eq!(defaulted.text, "es:DefaultTerm");

    let overridden = bonded
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav1s.clone(),
                prompt: Some("CustomTerm".into()),
                ..Default::default()
            },
            language: Some("pl-PL".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(overridden.language.as_deref(), Some("pl"));
    assert_eq!(overridden.text, "pl:CustomTerm");

    // Engine failure modes surface as Unavailable and never poison subsequent calls.
    for mode in ["malloc", "load", "models", "ccall"] {
        std::fs::write(&fail_flag, mode).unwrap();
        assert_eq!(
            bonded
                .transcribe(&TranscribeParams {
                    recording: SpeechRecording {
                        audio: wav1s.clone(),
                        ..Default::default()
                    },
                    ..Default::default()
                })
                .await
                .err(),
            Some(HttpError::Unavailable),
            "expected Unavailable for failure mode {mode}"
        );
    }
    let _ = std::fs::remove_file(&fail_flag);
    assert_eq!(
        bonded
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: wav1s,
                    ..Default::default()
                },
                ..Default::default()
            })
            .await
            .unwrap()
            .text,
        "es:DefaultTerm"
    );

    // Concurrent transcribe_stream sessions serialize on the single-engine gate without interleaving.
    let _ = std::fs::remove_file(&trace_file);
    let block_1s = vec![0u8; WHISTLE_SAMPLE_RATE as usize * 2];
    let make_stream = |prompt: &str| {
        let frames = vec![Ok(block_1s.clone()), Ok(block_1s.clone())];
        let prompt = prompt.to_owned();
        let p = provider.clone();
        async move {
            let mut evs = SpeechProvider::transcribe_stream(
                &p,
                Box::pin(stream::iter(frames)),
                TranscribeStreamParams {
                    prompt: Some(prompt),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let mut final_text = None;
            while let Some(ev) = evs.next().await {
                if let TranscriptionStreamEvent::Final { text, .. } = ev {
                    final_text = Some(text);
                }
            }
            final_text
        }
    };
    let (res_a, res_b) = tokio::join!(make_stream("STREAM_A"), make_stream("STREAM_B"));
    assert_eq!(res_a.as_deref(), Some("STREAM_A STREAM_A"));
    assert_eq!(res_b.as_deref(), Some("STREAM_B STREAM_B"));
    let trace_lines: Vec<String> = std::fs::read_to_string(&trace_file)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    // One stream's two blocks + stop must complete before the other stream's first block starts.
    assert_eq!(trace_lines.len(), 6);
    assert_eq!(trace_lines[2], "stop");
    assert_eq!(trace_lines[5], "stop");
    assert_eq!(trace_lines[0], trace_lines[1]);
    assert_eq!(trace_lines[3], trace_lines[4]);
    assert_ne!(trace_lines[0], trace_lines[3]);

    // Cancellation releases the worker cleanly so a following stream completes.
    let params = TranscribeStreamParams::default();
    let token = params.cancellation.clone();
    let mut cancelled = bonded
        .transcribe_stream(Box::pin(stream::pending()), params)
        .await
        .unwrap();
    token.cancel();
    assert!(cancelled.next().await.is_none());
    drop(cancelled);
    assert_eq!(
        make_stream("AFTER_CANCEL").await.as_deref(),
        Some("AFTER_CANCEL AFTER_CANCEL")
    );

    let _ = std::fs::remove_dir_all(&dir);
}
