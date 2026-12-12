use std::time::Duration;

use axum::{
    Router,
    extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    response::Response,
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use molecule_api::{
    ai_speech::{SpeechProvider, SpeechRecording, TranscribeParams, TranscribeStreamParams},
    http::HttpError,
    secrets::Definitions,
};
use molecule_api_ai_speech_realtime::{
    Audio8, Audio8Config, Audio8Language, CONFUCIUS4_EOS, Confucius4, Confucius4Config,
    StreamOptions, target_delay,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn audio8_uses_vllm_commit_and_base64_protocol_with_split_pcm() {
    let base = serve(Router::new().route("/v1/realtime", get(audio8_upgrade))).await;
    let provider = Audio8::new(Audio8Config {
        endpoint: format!("{base}/v1/realtime"),
        target_delay_ms: 320,
        final_timeout: Duration::from_secs(3),
        ..Audio8Config::default()
    })
    .unwrap();
    let provider: &dyn SpeechProvider = &provider;
    assert!(!provider.streaming_append_only());
    let chunks = vec![Ok(vec![0x10]), Ok(vec![0, 0x20, 0])];
    let stream = provider
        .transcribe_stream(
            Box::pin(stream::iter(chunks)),
            TranscribeStreamParams {
                sample_rate: std::num::NonZeroU32::new(8_000),
                language: Some("zh-CN".into()),
                model: Some("rust-fixture-model".into()),
                ..TranscribeStreamParams::default()
            },
        )
        .await
        .unwrap();
    let events = stream.collect::<Vec<_>>().await;
    assert_eq!(
        json!(events),
        json!([{"type":"partial","text":"你"},{"type":"final","text":"你好"}])
    );
}

async fn audio8_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        assert_eq!(
            incoming_json(&mut socket).await,
            json!({
                "type": "session.update", "model": "rust-fixture-model",
                "language": "zh", "target_delay_ms": 320
            })
        );
        assert_eq!(
            incoming_json(&mut socket).await,
            json!({
                "type": "input_audio_buffer.commit", "final": false
            })
        );
        let frame = incoming_json(&mut socket).await;
        assert_eq!(frame["type"], "input_audio_buffer.append");
        assert_eq!(
            STANDARD.decode(frame["audio"].as_str().unwrap()).unwrap(),
            [16, 0, 24, 0, 32, 0, 32, 0]
        );
        assert_eq!(
            incoming_json(&mut socket).await,
            json!({
                "type": "input_audio_buffer.commit", "final": true
            })
        );
        outgoing_json(
            &mut socket,
            json!({"type": "transcription.delta", "delta": "你"}),
        )
        .await;
        outgoing_json(
            &mut socket,
            json!({"type": "transcription.done", "text": "你好"}),
        )
        .await;
    })
}

#[tokio::test]
async fn confucius4_stream_publishes_delta_segment_and_turn_end() {
    let base = serve(Router::new().route("/asr_stream_api_v1", get(confucius4_upgrade))).await;
    let config = Confucius4Config {
        endpoint: format!("{base}/asr_stream_api_v1"),
        use_vad: true,
        smooth: Some(false),
        final_timeout: Duration::from_secs(3),
        ..Confucius4Config::default()
    };
    let provider = Confucius4::new(config, Some("rust-protocol-fixture")).unwrap();
    let provider: &dyn SpeechProvider = &provider;
    assert!(provider.streaming_append_only());
    let output = provider
        .transcribe_stream(
            Box::pin(stream::iter([Ok(vec![1, 0, 2, 0])])),
            TranscribeStreamParams {
                prompt: Some("Recognize cloud terms".into()),
                ..TranscribeStreamParams::default()
            },
        )
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert_eq!(
        json!(output),
        json!([
            {"type":"delta","text":"first"}, {"type":"final","text":"first"},
            {"type":"turn-end"}, {"type":"delta","text":"second"},
            {"type":"final","text":"second"}
        ])
    );
}

async fn confucius4_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let header = incoming_json(&mut socket).await;
        assert_eq!(header["channels"], 1);
        assert_eq!(header["sample_rate"], 16000);
        assert_eq!(header["language"], "zhen");
        assert_eq!(header["system_prompt"], "Recognize cloud terms");
        assert_eq!(header["use_vad"], true);
        assert_eq!(header["smooth"], false);
        assert!(header["secret_key"] == "rust-protocol-fixture");
        assert!(uuid::Uuid::parse_str(header["requestId"].as_str().unwrap()).is_ok());
        let bytes = socket.recv().await.unwrap().unwrap();
        assert_eq!(bytes, Message::Binary(vec![1, 0, 2, 0].into()));
        let end = socket.recv().await.unwrap().unwrap();
        assert_eq!(end, Message::Text(CONFUCIUS4_EOS.into()));
        outgoing_json(
            &mut socket,
            json!({"msg": {"text": "first", "reset": true}}),
        )
        .await;
        outgoing_json(&mut socket, json!({"msg": {"text": "second"}})).await;
        socket
            .send(Message::Close(Some(CloseFrame {
                code: 1000,
                reason: "".into(),
            })))
            .await
            .unwrap();
    })
}

#[tokio::test]
async fn confucius4_rejects_oversized_prompts_and_surfaces_auth_close_code() {
    let base = serve(Router::new().route("/", get(reject_upgrade))).await;
    assert!(matches!(
        Confucius4::new(Confucius4Config::default(), None),
        Err(HttpError::InvalidConfiguration)
    ));
    let provider = Confucius4::new(
        Confucius4Config {
            endpoint: base,
            final_timeout: Duration::from_secs(3),
            ..Confucius4Config::default()
        },
        Some("rust-protocol-fixture"),
    )
    .unwrap();
    let options = StreamOptions {
        prompt: Some("🙂".repeat(2001)),
        ..StreamOptions::default()
    };
    let result = provider
        .transcribe_stream(Box::pin(stream::empty()), options)
        .await;
    assert!(matches!(result, Err(HttpError::InvalidRequest)));
    let mut stream = provider
        .transcribe_stream(Box::pin(stream::empty()), StreamOptions::default())
        .await
        .unwrap();
    assert_eq!(stream.next().await, Some(Err(HttpError::Rejected(4401))));
}

async fn reject_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let _ = incoming_json(&mut socket).await;
        socket
            .send(Message::Close(Some(CloseFrame {
                code: 4401,
                reason: "fixture".into(),
            })))
            .await
            .unwrap();
    })
}

async fn serve(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    format!("ws://{address}")
}

async fn incoming_json(socket: &mut WebSocket) -> Value {
    let message = socket.recv().await.unwrap().unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

async fn outgoing_json(socket: &mut WebSocket, json: Value) {
    socket
        .send(Message::Text(json.to_string().into()))
        .await
        .unwrap();
}

fn encode_wav_16k(samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&16_000u32.to_le_bytes());
    out.extend_from_slice(&(16_000u32 * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());
    for &sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

#[tokio::test]
async fn audio8_transcribes_wav_validates_delays_and_languages_and_handles_errors_and_cancellation()
{
    assert_eq!(
        Audio8Language::parse(Some("en-US"), Audio8Language::Chinese)
            .unwrap()
            .as_str(),
        "en"
    );
    assert_eq!(
        Audio8Language::parse(None, Audio8Language::Chinese)
            .unwrap()
            .as_str(),
        "zh"
    );
    assert_eq!(
        Audio8Language::parse(Some(""), Audio8Language::Chinese)
            .unwrap()
            .as_str(),
        "zh"
    );
    assert_eq!(
        Audio8Language::parse(Some("fr"), Audio8Language::English).err(),
        Some(HttpError::InvalidRequest)
    );
    for ok_delay in [240, 320, 360, 400, 480, 560] {
        assert_eq!(target_delay(ok_delay), Ok(ok_delay));
    }
    for bad_delay in [200, 500, 600] {
        assert_eq!(
            target_delay(bad_delay),
            Err(HttpError::InvalidConfiguration)
        );
    }

    let definitions = Definitions::default();
    Audio8::register_secrets(&definitions);
    assert!(definitions.get("AUDIO8_REALTIME_URL").is_some());
    assert!(definitions.get("AUDIO8_TARGET_DELAY_MS").is_some());

    let app = Router::new()
        .route("/ok", get(audio8_echo_upgrade))
        .route("/err", get(audio8_error_upgrade))
        .route("/close-early", get(audio8_close_early_upgrade))
        .route("/stall", get(audio8_stall_upgrade));
    let base = serve(app).await;

    let provider = Audio8::new(Audio8Config {
        endpoint: format!("{base}/ok"),
        final_timeout: Duration::from_secs(3),
        ..Audio8Config::default()
    })
    .unwrap();
    let speech: &dyn SpeechProvider = &provider;
    assert_eq!(speech.name(), "audio8");

    // Non-WAV audio is rejected locally before connecting.
    assert_eq!(
        speech
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: vec![0; 16],
                    filename: Some("memo.m4a".into()),
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // WAV buffer transcription streams and returns normalized language + final text.
    let wav = encode_wav_16k(&vec![7i16; 1600]);
    let transcript = speech
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav,
                ..SpeechRecording::default()
            },
            language: Some("zh-CN".into()),
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(transcript.text, "你好");
    assert_eq!(transcript.language.as_deref(), Some("zh"));

    // diarize is ignored, large chunks (>64KB) and odd trailing byte are handled cleanly.
    let mut big_pcm = vec![0u8; 70_001];
    big_pcm[0] = 1;
    let stream = speech
        .transcribe_stream(
            Box::pin(stream::iter([Ok(big_pcm)])),
            TranscribeStreamParams {
                sample_rate: std::num::NonZeroU32::new(16_000),
                language: Some("en-US".into()),
                diarize: Some(true),
                ..TranscribeStreamParams::default()
            },
        )
        .await
        .unwrap();
    let events = stream.collect::<Vec<_>>().await;
    assert_eq!(
        events.last().map(|e| json!(e)),
        Some(json!({"type": "final", "text": "你好"}))
    );

    // Unsupported language rejected before connecting.
    assert_eq!(
        speech
            .transcribe_stream(
                Box::pin(stream::empty()),
                TranscribeStreamParams {
                    language: Some("fr".into()),
                    ..TranscribeStreamParams::default()
                },
            )
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // Server error frame turns into an error event and ends the stream.
    let err_provider = Audio8::new(Audio8Config {
        endpoint: format!("{base}/err"),
        final_timeout: Duration::from_secs(3),
        ..Audio8Config::default()
    })
    .unwrap();
    let events = SpeechProvider::transcribe_stream(
        &err_provider,
        Box::pin(stream::iter([Ok(vec![0u8; 320])])),
        TranscribeStreamParams::default(),
    )
    .await
    .unwrap()
    .collect::<Vec<_>>()
    .await;
    assert_eq!(events.len(), 1);
    assert_eq!(json!(events[0])["type"], "error");

    // Premature close before transcription.done turns into an error event.
    let early_provider = Audio8::new(Audio8Config {
        endpoint: format!("{base}/close-early"),
        final_timeout: Duration::from_secs(3),
        ..Audio8Config::default()
    })
    .unwrap();
    let events = SpeechProvider::transcribe_stream(
        &early_provider,
        Box::pin(stream::iter([Ok(vec![0u8; 320])])),
        TranscribeStreamParams::default(),
    )
    .await
    .unwrap()
    .collect::<Vec<_>>()
    .await;
    assert_eq!(events.len(), 1);
    assert_eq!(json!(events[0])["type"], "error");

    // Cancellation stops the stream cleanly without emitting an error.
    let stall_provider = Audio8::new(Audio8Config {
        endpoint: format!("{base}/stall"),
        final_timeout: Duration::from_secs(10),
        ..Audio8Config::default()
    })
    .unwrap();
    let cancel = CancellationToken::new();
    let pending_audio = stream::pending::<Result<Vec<u8>, HttpError>>();
    let stream = SpeechProvider::transcribe_stream(
        &stall_provider,
        Box::pin(pending_audio),
        TranscribeStreamParams {
            cancellation: cancel.clone(),
            ..TranscribeStreamParams::default()
        },
    )
    .await
    .unwrap();
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        cancel_trigger.cancel();
    });
    let events = stream.collect::<Vec<_>>().await;
    assert!(events.is_empty());
}

async fn audio8_echo_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let mut saw_final = false;
        while let Some(Ok(msg)) = socket.recv().await {
            if let Message::Text(text) = msg
                && let Ok(frame) = serde_json::from_str::<Value>(&text)
            {
                if frame["type"] == "input_audio_buffer.append" {
                    let decoded = STANDARD.decode(frame["audio"].as_str().unwrap()).unwrap();
                    assert_eq!(decoded.len() % 2, 0);
                } else if frame["type"] == "input_audio_buffer.commit" && frame["final"] == true {
                    saw_final = true;
                    outgoing_json(
                        &mut socket,
                        json!({"type": "transcription.delta", "delta": "你"}),
                    )
                    .await;
                    outgoing_json(
                        &mut socket,
                        json!({"type": "transcription.done", "text": "你好"}),
                    )
                    .await;
                    break;
                }
            }
        }
        assert!(saw_final);
    })
}

async fn audio8_error_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let _ = incoming_json(&mut socket).await;
        outgoing_json(
            &mut socket,
            json!({"type": "error", "message": "model not loaded"}),
        )
        .await;
    })
}

async fn audio8_close_early_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        while let Some(Ok(msg)) = socket.recv().await {
            if let Message::Text(text) = msg
                && let Ok(frame) = serde_json::from_str::<Value>(&text)
                && frame["type"] == "input_audio_buffer.commit"
                && frame["final"] == true
            {
                let _ = socket
                    .send(Message::Close(Some(CloseFrame {
                        code: 1006,
                        reason: "".into(),
                    })))
                    .await;
                break;
            }
        }
    })
}

async fn audio8_stall_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move { while let Some(Ok(_)) = socket.recv().await {} })
}

#[tokio::test]
async fn confucius4_transcribes_wav_handles_server_errors_and_registers_secrets() {
    let definitions = Definitions::default();
    Confucius4::register_secrets(&definitions);
    for key in [
        "CONFUCIUS4_WS_URL",
        "CONFUCIUS4_SECRET_KEY",
        "CONFUCIUS4_SYSTEM_PROMPT",
    ] {
        assert!(definitions.get(key).is_some(), "missing secret {key}");
    }
    assert!(definitions.get("CONFUCIUS4_SECRET_KEY").unwrap().required);
    assert!(!definitions.get("CONFUCIUS4_WS_URL").unwrap().required);

    let app = Router::new()
        .route("/ok", get(confucius4_multi_segment_upgrade))
        .route("/err", get(confucius4_status_error_upgrade))
        .route("/reject", get(reject_upgrade));
    let base = serve(app).await;

    let provider = Confucius4::new(
        Confucius4Config {
            endpoint: format!("{base}/ok"),
            final_timeout: Duration::from_secs(3),
            ..Confucius4Config::default()
        },
        Some("rust-protocol-fixture"),
    )
    .unwrap();
    let speech: &dyn SpeechProvider = &provider;
    assert_eq!(speech.name(), "confucius4");

    // Non-WAV rejected locally.
    assert_eq!(
        speech
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: vec![0; 16],
                    filename: Some("memo.webm".into()),
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            })
            .await
            .err(),
        Some(HttpError::InvalidRequest)
    );

    // WAV transcription joins all segments across resets.
    let wav = encode_wav_16k(&vec![0i16; 2560]);
    let result = speech
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: wav,
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(result.text, "字。ok");

    // 48 kHz resampling produces 160 ms (5120 byte) binary blocks, ignores diarize, drops odd byte.
    let pcm_48k = vec![0u8; 7680 * 2 + 1];
    let events = speech
        .transcribe_stream(
            Box::pin(stream::iter([Ok(pcm_48k)])),
            TranscribeStreamParams {
                sample_rate: std::num::NonZeroU32::new(48_000),
                diarize: Some(true),
                ..TranscribeStreamParams::default()
            },
        )
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert!(
        events
            .iter()
            .any(|event| json!(event) == json!({"type": "turn-end"}))
    );

    // status:"error" does not expose the server payload.
    let err_provider = Confucius4::new(
        Confucius4Config {
            endpoint: format!("{base}/err"),
            final_timeout: Duration::from_secs(3),
            ..Confucius4Config::default()
        },
        Some("rust-protocol-fixture"),
    )
    .unwrap();
    let events = SpeechProvider::transcribe_stream(
        &err_provider,
        Box::pin(stream::empty()),
        TranscribeStreamParams::default(),
    )
    .await
    .unwrap()
    .collect::<Vec<_>>()
    .await;
    assert_eq!(events.len(), 1);
    let err_json = json!(events[0]);
    assert_eq!(err_json["type"], "error");
    assert!(
        !err_json["message"]
            .as_str()
            .unwrap()
            .contains("fixture-secret-leak")
    );

    // Close 4401 during transcribe() surfaces HttpError::Rejected(4401).
    let reject_provider = Confucius4::new(
        Confucius4Config {
            endpoint: format!("{base}/reject"),
            final_timeout: Duration::from_secs(3),
            ..Confucius4Config::default()
        },
        Some("rust-protocol-fixture"),
    )
    .unwrap();
    let wav = encode_wav_16k(&vec![0i16; 160]);
    assert_eq!(
        SpeechProvider::transcribe(
            &reject_provider,
            &TranscribeParams {
                recording: SpeechRecording {
                    audio: wav,
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            }
        )
        .await
        .err(),
        Some(HttpError::Rejected(4401))
    );
}

async fn confucius4_multi_segment_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let _header = incoming_json(&mut socket).await;
        let mut total_bytes = 0usize;
        while let Some(Ok(msg)) = socket.recv().await {
            match msg {
                Message::Binary(bytes) => {
                    assert_eq!(bytes.len(), 5120);
                    total_bytes += bytes.len();
                    outgoing_json(
                        &mut socket,
                        json!({"status": "success", "requestId": "r", "msg": {"text": "字", "reset": false}}),
                    )
                    .await;
                }
                Message::Text(text) if text.as_str() == CONFUCIUS4_EOS => {
                    assert_eq!(total_bytes, 5120);
                    outgoing_json(
                        &mut socket,
                        json!({"status": "success", "requestId": "r", "msg": {"text": "。", "reset": true}}),
                    )
                    .await;
                    outgoing_json(
                        &mut socket,
                        json!({"status": "success", "requestId": "r", "msg": {"text": "ok", "reset": false}}),
                    )
                    .await;
                    let _ = socket
                        .send(Message::Close(Some(CloseFrame {
                            code: 1000,
                            reason: "".into(),
                        })))
                        .await;
                    break;
                }
                _ => {}
            }
        }
    })
}

async fn confucius4_status_error_upgrade(ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(|mut socket| async move {
        let _header = incoming_json(&mut socket).await;
        outgoing_json(
            &mut socket,
            json!({"status": "error", "requestId": "r", "msg": "fixture-secret-leak"}),
        )
        .await;
    })
}
