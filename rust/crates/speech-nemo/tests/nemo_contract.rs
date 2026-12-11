use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::{
        Multipart, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{StreamExt, stream};
use molecule_api::{
    ai_speech::{
        DiarizeParams, SpeechProvider, SpeechRecording, TranscribeParams, TranscribeStreamParams,
        TranscriptionFormat, TranscriptionStreamEvent,
    },
    http::HttpError,
};
use molecule_api_ai_speech_nemo_speech::{Config, NemoSpeech, RealtimeOptions, TranscriptionEvent};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[derive(Default)]
struct Observed {
    transcriptions: usize,
    diarizations: usize,
}

#[tokio::test]
async fn nemo_multipart_converts_pcm_and_reports_native_speaker_runs() {
    let (provider, seen) = fixture().await;
    let mut params = TranscribeParams {
        recording: SpeechRecording {
            audio: stereo_wave(),
            ..SpeechRecording::default()
        },
        language: Some("en".into()),
        diarize: Some(true),
        max_speakers: Some(2),
        ..TranscribeParams::default()
    };
    let result = provider.transcribe(&params).await.unwrap();
    assert_eq!(result.text, "hello rust there");
    let words = result.words.unwrap();
    assert_eq!(words[0].speaker.as_deref(), Some("speaker_2"));
    assert_eq!(words[2].speaker.as_deref(), Some("speaker_0"));
    let segments = result.segments.unwrap();
    assert_eq!(segments.len(), 2);
    assert_eq!(segments[0].text, "hello rust");
    assert_eq!(segments[0].end, 0.5);
    params.recording.response_format = Some(TranscriptionFormat::Text);
    assert!(matches!(
        provider.transcribe(&params).await,
        Err(HttpError::InvalidRequest)
    ));
    params.diarize = Some(false);
    assert_eq!(
        provider.transcribe(&params).await.unwrap().text,
        "rust text"
    );
    let spans = provider
        .diarize(&params.recording.audio, Some(2))
        .await
        .unwrap();
    assert_eq!(spans[0].speaker, "speaker_2");
    assert_eq!(spans[1].speaker, "speaker_unknown");
    assert!(matches!(
        provider.diarize(&params.recording.audio, Some(9)).await,
        Err(HttpError::InvalidRequest)
    ));
    let seen = seen.lock().unwrap();
    assert_eq!((seen.transcriptions, seen.diarizations), (2, 1));
}

#[tokio::test]
async fn nemo_streams_split_pcm_frames_and_waits_for_completed_transcriptions() {
    let (provider, _) = fixture().await;
    let mut events = provider
        .transcribe_stream(
            Box::pin(stream::iter([Ok(vec![0xe8]), Ok(vec![0x03, 0xb8, 0x0b])])),
            RealtimeOptions {
                sample_rate: 8000,
                final_timeout: Duration::from_secs(2),
            },
        )
        .await
        .unwrap();
    let partial = events.next().await.unwrap().unwrap();
    assert!(matches!(partial,TranscriptionEvent::Partial{text} if text=="rust"));
    let completed = events.next().await.unwrap().unwrap();
    let TranscriptionEvent::Final { text, words } = completed else {
        panic!("expected final event");
    };
    assert_eq!(text, "rust audio");
    assert_eq!(words[0].speaker.as_deref(), Some("speaker_4"));
    assert!(events.next().await.is_none());
}

#[tokio::test]
async fn nemo_exposes_streaming_and_diarization_through_the_speech_bond() {
    let (provider, seen) = fixture().await;
    let provider: &dyn SpeechProvider = &provider;
    assert!(!provider.streaming_append_only());
    let diarization = provider
        .diarize(&DiarizeParams {
            audio: stereo_wave(),
            ..DiarizeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(diarization.segments[0].speaker, "speaker_2");
    assert_eq!(seen.lock().unwrap().diarizations, 1);

    let audio = Box::pin(stream::iter([Ok(vec![0xe8]), Ok(vec![0x03, 0xb8, 0x0b])]));
    let settings = TranscribeStreamParams {
        sample_rate: std::num::NonZeroU32::new(8_000),
        ..TranscribeStreamParams::default()
    };
    let mut events = provider.transcribe_stream(audio, settings).await.unwrap();
    assert!(
        matches!(events.next().await, Some(TranscriptionStreamEvent::Partial { text }) if text == "rust")
    );
    assert!(
        matches!(events.next().await, Some(TranscriptionStreamEvent::Final { text, words: Some(words) })
        if text == "rust audio" && words[0].speaker.as_deref() == Some("speaker_4"))
    );
    assert!(events.next().await.is_none());

    let cancelled = TranscribeStreamParams::default();
    cancelled.cancellation.cancel();
    let mut events = provider
        .transcribe_stream(Box::pin(stream::pending()), cancelled)
        .await
        .unwrap();
    assert!(events.next().await.is_none());
}

async fn fixture() -> (NemoSpeech, Arc<Mutex<Observed>>) {
    let seen = Arc::new(Mutex::new(Observed::default()));
    let router = Router::new()
        .route("/v1/audio/transcriptions", post(transcription))
        .route("/v1/audio/diarizations", post(diarization))
        .route("/v1/audio/transcriptions/realtime", get(websocket))
        .with_state(seen.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let provider = NemoSpeech::new(
        Config {
            endpoint,
            default_model: Some("rust-speech".into()),
            timeout: Duration::from_secs(2),
            session_update: Some(json!({"session":{"model":"rust-speech"}})),
        },
        Some("rust-nemo-fixture"),
    )
    .unwrap();
    (provider, seen)
}

async fn transcription(
    State(seen): State<Arc<Mutex<Observed>>>,
    headers: HeaderMap,
    form: Multipart,
) -> Response {
    assert_eq!(headers["authorization"], "Bearer rust-nemo-fixture");
    let fields = multipart(form).await;
    seen.lock().unwrap().transcriptions += 1;
    assert_eq!(fields["model"], "rust-speech");
    assert_eq!(fields["language"], "en");
    if fields["response_format"] == "text" {
        assert!(!fields.contains_key("diarization"));
        "rust text".into_response()
    } else {
        assert_eq!(fields["response_format"], "verbose_json");
        assert_eq!(fields["diarization"], "true");
        Json(json!({
            "text":"hello rust there","words":[
                {"word":"hello","start":0.0,"end":0.3,"speaker":2},
                {"word":"rust","start":0.3,"end":0.5,"speaker":"speaker-02"},
                {"word":"there","start":0.5,"end":0.9,"speaker":"0"}
            ]
        }))
        .into_response()
    }
}

async fn diarization(
    State(seen): State<Arc<Mutex<Observed>>>,
    headers: HeaderMap,
    form: Multipart,
) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer rust-nemo-fixture");
    assert!(multipart(form).await.is_empty());
    seen.lock().unwrap().diarizations += 1;
    Json(json!({"segments":[{"start":2.0,"end":3.0},{"start":0.0,"end":1.5,"speaker":"2"}]}))
}

async fn multipart(mut form: Multipart) -> BTreeMap<String, String> {
    let mut fields = BTreeMap::new();
    let mut audio = false;
    while let Some(field) = form.next_field().await.unwrap() {
        let name = field.name().unwrap().to_owned();
        if name == "file" {
            assert_eq!(field.file_name(), Some("audio.wav"));
            assert_eq!(field.content_type(), Some("audio/wav"));
            let bytes = field.bytes().await.unwrap();
            assert_eq!(u16::from_le_bytes(bytes[22..24].try_into().unwrap()), 1);
            assert_eq!(u32::from_le_bytes(bytes[24..28].try_into().unwrap()), 16000);
            let samples = bytes[44..]
                .chunks_exact(2)
                .map(|sample| i16::from_le_bytes([sample[0], sample[1]]))
                .collect::<Vec<_>>();
            assert_eq!(samples, [200, 250, 300, 300]);
            audio = true;
        } else {
            fields.insert(name, field.text().await.unwrap());
        }
    }
    assert!(audio);
    fields
}

async fn websocket(headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    assert_eq!(headers["authorization"], "Bearer rust-nemo-fixture");
    upgrade.on_upgrade(realtime)
}

async fn realtime(mut socket: WebSocket) {
    socket
        .send(Message::Text(
            json!({"type":"session.created"}).to_string().into(),
        ))
        .await
        .unwrap();
    let update = socket.recv().await.unwrap().unwrap().into_text().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&update).unwrap()["type"],
        "session.update"
    );
    let audio = socket.recv().await.unwrap().unwrap().into_data();
    let samples = audio
        .chunks_exact(2)
        .map(|sample| i16::from_le_bytes([sample[0], sample[1]]))
        .collect::<Vec<_>>();
    assert_eq!(samples, [1000, 2000, 3000, 3000]);
    let commit = socket.recv().await.unwrap().unwrap().into_text().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&commit).unwrap()["type"],
        "input_audio_buffer.commit"
    );
    for event in [
        json!({"type":"conversation.item.input_audio_transcription.delta","delta":"rust"}),
        json!({"type":"conversation.item.input_audio_transcription.completed","transcript":"rust audio","words":[{"word":"rust","speaker":4}]}),
    ] {
        socket
            .send(Message::Text(event.to_string().into()))
            .await
            .unwrap();
    }
}

fn stereo_wave() -> Vec<u8> {
    let mut wave = b"RIFF".to_vec();
    wave.extend_from_slice(&44u32.to_le_bytes());
    wave.extend_from_slice(b"WAVEfmt ");
    wave.extend_from_slice(&16u32.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&2u16.to_le_bytes());
    wave.extend_from_slice(&8000u32.to_le_bytes());
    wave.extend_from_slice(&32000u32.to_le_bytes());
    wave.extend_from_slice(&4u16.to_le_bytes());
    wave.extend_from_slice(&16u16.to_le_bytes());
    wave.extend_from_slice(b"data");
    wave.extend_from_slice(&8u32.to_le_bytes());
    for sample in [100i16, 300, 200, 400] {
        wave.extend_from_slice(&sample.to_le_bytes());
    }
    wave
}

#[test]
fn nemo_helpers_register_optional_secrets_and_normalize_wav_and_speakers() {
    use molecule_api::{ai_speech::TranscriptionWord, secrets::Definitions};
    use molecule_api_ai_speech_nemo_speech::{
        decode_wav, encode_wav, is_wav, register_secrets, samples_to_bytes, segments_from_words,
        speaker_label, wav_to_target_pcm,
    };

    let defs = Definitions::default();
    register_secrets(&defs);
    let url_def = defs.get("NEMO_SPEECH_URL").expect("NEMO_SPEECH_URL");
    let key_def = defs
        .get("NEMO_SPEECH_API_KEY")
        .expect("NEMO_SPEECH_API_KEY");
    assert!(!url_def.required);
    assert!(!key_def.required);

    assert_eq!(speaker_label(&json!(2)).as_deref(), Some("speaker_2"));
    assert_eq!(
        speaker_label(&json!("speaker_1")).as_deref(),
        Some("speaker_1")
    );
    assert_eq!(speaker_label(&json!("3")).as_deref(), Some("speaker_3"));
    assert_eq!(
        speaker_label(&json!("speaker-02")).as_deref(),
        Some("speaker_2")
    );
    assert_eq!(
        speaker_label(&json!("speaker__1")).as_deref(),
        Some("speaker__1")
    );
    assert_eq!(speaker_label(&json!("alice")).as_deref(), Some("alice"));
    assert_eq!(speaker_label(&Value::Null), None);

    assert!(
        segments_from_words(&[TranscriptionWord {
            word: "a".into(),
            start: 0.0,
            end: 1.0,
            speaker: None,
        }])
        .is_none()
    );

    let encoded = encode_wav(&[100, -200, 300], 16_000);
    assert!(is_wav(&encoded));
    assert!(!is_wav(&[0, 0, 0, 0x20, 0x66, 0x74]));
    let decoded = decode_wav(&encoded).unwrap();
    assert_eq!(decoded.sample_rate, 16_000);
    assert_eq!(decoded.channels, 1);
    assert_eq!(decoded.samples, vec![100, -200, 300]);
    assert_eq!(
        wav_to_target_pcm(&encoded).unwrap(),
        samples_to_bytes(&[100, -200, 300])
    );
}

#[tokio::test]
async fn nemo_rejects_non_wav_omits_auth_when_keyless_and_handles_stream_edge_cases() {
    use axum::extract::ws::CloseFrame;

    let router = Router::new()
        .route(
            "/v1/audio/transcriptions",
            post(|headers: HeaderMap, _form: Multipart| async move {
                assert!(!headers.contains_key("authorization"));
                "WEBVTT"
            }),
        )
        .route(
            "/v1/audio/transcriptions/realtime",
            get(|headers: HeaderMap, upgrade: WebSocketUpgrade| async move {
                assert!(!headers.contains_key("authorization"));
                let scenario = headers
                    .get("x-test-scenario")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("odd-byte")
                    .to_owned();
                upgrade.on_upgrade(move |mut socket| async move {
                    if scenario == "abnormal" {
                        let _ = socket
                            .send(Message::Close(Some(CloseFrame {
                                code: 1011,
                                reason: "overloaded".into(),
                            })))
                            .await;
                        return;
                    }
                    socket
                        .send(Message::Text(
                            json!({"type":"session.created"}).to_string().into(),
                        ))
                        .await
                        .unwrap();
                    // Send a non-JSON frame that must be ignored per contract.
                    socket
                        .send(Message::Text("not json at all".into()))
                        .await
                        .unwrap();
                    let _audio = socket.recv().await.unwrap().unwrap().into_data();
                    let _commit = socket.recv().await.unwrap().unwrap().into_text().unwrap();
                    socket
                        .send(Message::Text(
                            json!({
                                "type":"conversation.item.input_audio_transcription.completed",
                                "text":"ok",
                                "words": null
                            })
                            .to_string()
                            .into(),
                        ))
                        .await
                        .unwrap();
                })
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let provider = NemoSpeech::new(
        Config {
            endpoint: endpoint.clone(),
            default_model: None,
            timeout: Duration::from_secs(2),
            session_update: None,
        },
        None,
    )
    .unwrap()
    .with_final_timeout(Duration::from_secs(2))
    .unwrap();

    // Non-WAV rejected before HTTP call.
    assert!(matches!(
        provider
            .transcribe(&TranscribeParams {
                recording: SpeechRecording {
                    audio: vec![0, 0, 0, 0x20, 0x66, 0x74],
                    ..SpeechRecording::default()
                },
                ..TranscribeParams::default()
            })
            .await,
        Err(HttpError::InvalidRequest)
    ));

    // Keyless VTT response.
    let vtt = provider
        .transcribe(&TranscribeParams {
            recording: SpeechRecording {
                audio: stereo_wave(),
                response_format: Some(TranscriptionFormat::Vtt),
                ..SpeechRecording::default()
            },
            ..TranscribeParams::default()
        })
        .await
        .unwrap();
    assert_eq!(vtt.text, "WEBVTT");

    // Odd trailing byte in stream is dropped cleanly, non-JSON ignored, null words accepted.
    let mut events = provider
        .transcribe_stream(
            Box::pin(stream::iter([Ok(vec![0xe8, 0x03, 0x7f])])),
            RealtimeOptions {
                sample_rate: 16_000,
                final_timeout: Duration::from_secs(2),
            },
        )
        .await
        .unwrap();
    let completed = events.next().await.unwrap().unwrap();
    match completed {
        TranscriptionEvent::Final { text, words } => {
            assert_eq!(text, "ok");
            assert!(words.is_empty());
        }
        TranscriptionEvent::Partial { .. } => panic!("expected final event"),
    }
    assert!(events.next().await.is_none());

    // Server error frame produces an error event through SpeechProvider::transcribe_stream.
    let err_router = Router::new().route(
        "/v1/audio/transcriptions/realtime",
        get(|upgrade: WebSocketUpgrade| async move {
            upgrade.on_upgrade(|mut socket| async move {
                socket
                    .send(Message::Text(
                        json!({"type":"session.created"}).to_string().into(),
                    ))
                    .await
                    .unwrap();
                let _ = socket.recv().await;
                socket
                    .send(Message::Text(
                        json!({"type":"error","error":{"message":"bad frame"}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
            })
        }),
    );
    let err_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let err_endpoint = format!("http://{}", err_listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(err_listener, err_router).await.unwrap();
    });
    let err_provider = NemoSpeech::new(
        Config {
            endpoint: err_endpoint,
            default_model: None,
            timeout: Duration::from_secs(2),
            session_update: None,
        },
        None,
    )
    .unwrap();
    let speech: &dyn SpeechProvider = &err_provider;
    let mut err_events = speech
        .transcribe_stream(
            Box::pin(stream::iter([Ok(vec![0u8; 3200])])),
            TranscribeStreamParams::default(),
        )
        .await
        .unwrap();
    assert!(matches!(
        err_events.next().await,
        Some(TranscriptionStreamEvent::Error { .. })
    ));
}
