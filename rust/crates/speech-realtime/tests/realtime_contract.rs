use std::time::Duration;

use axum::{
    Router,
    extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    response::Response,
    routing::get,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream};
use molecule_api::http::HttpError;
use molecule_api_ai_speech_realtime::{
    Audio8, Audio8Config, CONFUCIUS4_EOS, Confucius4, Confucius4Config, StreamOptions,
    TranscriptionEvent,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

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
    assert!(!provider.streaming_append_only());
    let chunks = vec![Ok(vec![0x10]), Ok(vec![0, 0x20, 0])];
    let stream = provider
        .transcribe_stream(
            Box::pin(stream::iter(chunks)),
            StreamOptions {
                sample_rate: 8_000,
                language: Some("zh-CN".into()),
                model: Some("rust-fixture-model".into()),
                ..StreamOptions::default()
            },
        )
        .await
        .unwrap();
    let events = stream.collect::<Vec<_>>().await;
    assert_eq!(
        events,
        [
            Ok(TranscriptionEvent::Partial { text: "你".into() }),
            Ok(TranscriptionEvent::Final {
                text: "你好".into()
            }),
        ]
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
    assert!(provider.streaming_append_only());
    let output = provider
        .transcribe_stream(
            Box::pin(stream::iter([Ok(vec![1, 0, 2, 0])])),
            StreamOptions {
                prompt: Some("Recognize cloud terms".into()),
                ..StreamOptions::default()
            },
        )
        .await
        .unwrap()
        .collect::<Vec<_>>()
        .await;
    assert_eq!(
        output,
        [
            Ok(TranscriptionEvent::Delta {
                text: "first".into()
            }),
            Ok(TranscriptionEvent::Final {
                text: "first".into()
            }),
            Ok(TranscriptionEvent::TurnEnd),
            Ok(TranscriptionEvent::Delta {
                text: "second".into()
            }),
            Ok(TranscriptionEvent::Final {
                text: "second".into()
            }),
        ]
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
