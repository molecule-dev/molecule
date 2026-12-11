use std::{
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::TryStreamExt;
use molecule_api::ai_speech::{SpeechParams, SpeechProvider};
use molecule_api::{http::HttpError, secrets::Definitions};
use molecule_api_ai_speech_elevenlabs::{DEFAULT_VOICE_ID, ElevenLabs, Options};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::mpsc};

const FIXTURE_AUDIO: &[u8] = b"rust-elevenlabs-audio-fixture";

async fn synthesize(
    State(sender): State<mpsc::UnboundedSender<(Uri, HeaderMap, Value)>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> &'static [u8] {
    sender.send((uri, headers, body)).unwrap();
    FIXTURE_AUDIO
}

async fn voices() -> Json<Value> {
    Json(
        json!({"voices":[{"voice_id":"rust-voice","name":"Rust voice","category":"premade","labels":{"accent":"test"},"preview_url":"https://example.test/rust-voice.mp3"}]}),
    )
}

#[tokio::test]
async fn elevenlabs_formats_synthesis_streaming_and_voice_requests() {
    let (observed, mut requests) = mpsc::unbounded_channel();
    let app = Router::new()
        .route(
            &format!("/v1/text-to-speech/{DEFAULT_VOICE_ID}"),
            post(synthesize),
        )
        .route("/v1/text-to-speech/rust-voice/stream", post(synthesize))
        .route("/v1/voices", get(voices))
        .with_state(observed);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let provider = ElevenLabs::new(
        "rust-speech-fixture",
        Options {
            base_url,
            ..Options::default()
        },
    )
    .unwrap();
    let input = SpeechParams {
        text: "rust fixture".to_owned(),
        stability: Some(0.25),
        style: Some(0.1),
        use_speaker_boost: Some(false),
        speed: Some(1.05),
        language_code: Some("en".to_owned()),
        ..SpeechParams::default()
    };
    let audio = provider.synthesize(&input).await.unwrap();
    assert_eq!(audio.audio, FIXTURE_AUDIO);
    assert_eq!(audio.content_type, "audio/mpeg");
    let (uri, headers, body) = requests.try_recv().unwrap();
    assert!(uri.path().ends_with(DEFAULT_VOICE_ID));
    assert_eq!(uri.query(), Some("output_format=mp3_44100_128"));
    assert_eq!(headers["xi-api-key"], "rust-speech-fixture");
    assert_eq!(
        body["voice_settings"],
        json!({"stability":0.25,"similarity_boost":0.75,"style":0.1,"use_speaker_boost":false,"speed":1.05})
    );
    assert_eq!(body["language_code"], "en");
    let chunks = provider
        .stream(&SpeechParams {
            voice_id: "rust-voice".to_owned(),
            output_format: Some("pcm_16000".to_owned()),
            ..input
        })
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(chunks.concat(), FIXTURE_AUDIO);
    let (uri, _, _) = requests.try_recv().unwrap();
    assert!(uri.path().ends_with("/rust-voice/stream"));
    assert_eq!(uri.query(), Some("output_format=pcm_16000"));
    let models = provider.list_voices().await.unwrap();
    assert_eq!(models[0].voice_id, "rust-voice");
    assert_eq!(models[0].labels.as_ref().unwrap()["accent"], "test");
    server.abort();
}

#[tokio::test]
#[ignore = "requires configured ElevenLabs credentials for one small speech synthesis request"]
async fn elevenlabs_live_synthesis_produces_mp3_audio() {
    let provider =
        ElevenLabs::from_env().unwrap_or_else(|_| panic!("ElevenLabs configuration unavailable"));
    let audio = provider
        .synthesize(&SpeechParams {
            text: "Rust verification.".to_owned(),
            ..SpeechParams::default()
        })
        .await
        .unwrap_or_else(|error| panic!("ElevenLabs synthesis failed: {error}"));
    assert_eq!(audio.content_type, "audio/mpeg");
    assert!(
        audio.audio.len() > 128,
        "ElevenLabs returned too little audio"
    );
    assert!(
        audio.audio.starts_with(b"ID3")
            || audio.audio.starts_with(&[0xff, 0xfb])
            || audio.audio.starts_with(&[0xff, 0xf3]),
        "ElevenLabs returned an unexpected audio encoding"
    );
}

#[tokio::test]
#[ignore = "requires configured ElevenLabs credentials for the read-only voices API"]
async fn elevenlabs_live_voice_list_returns_configured_account_voices() {
    let provider =
        ElevenLabs::from_env().unwrap_or_else(|_| panic!("ElevenLabs configuration unavailable"));
    let voices = provider
        .list_voices()
        .await
        .unwrap_or_else(|error| panic!("ElevenLabs voice listing failed: {error}"));
    assert!(
        voices
            .iter()
            .any(|voice| !voice.voice_id.is_empty() && !voice.name.is_empty()),
        "ElevenLabs returned no identifiable voice"
    );
}

#[tokio::test]
#[ignore = "requires configured ElevenLabs credentials and makes one short stock-voice streaming request"]
async fn elevenlabs_live_streaming_produces_mp3_audio() {
    let key =
        std::env::var("ELEVENLABS_API_KEY").expect("configure the ElevenLabs sandbox credential");
    assert!(!key.is_empty());
    let provider = ElevenLabs::new(&key, Options::default()).unwrap();
    let chunks = provider
        .stream(&SpeechParams {
            text: "Rust streaming verification.".into(),
            ..SpeechParams::default()
        })
        .await
        .unwrap_or_else(|error| panic!("ElevenLabs streaming failed: {error}"));
    let mut audio = Vec::new();
    tokio::pin!(chunks);
    while let Some(bytes) = chunks
        .try_next()
        .await
        .unwrap_or_else(|error| panic!("ElevenLabs audio delivery failed: {error}"))
    {
        audio.extend(bytes);
    }
    assert!(
        audio.len() > 128,
        "ElevenLabs returned too little streamed audio"
    );
    assert!(
        audio.starts_with(b"ID3")
            || audio.starts_with(&[0xff, 0xfb])
            || audio.starts_with(&[0xff, 0xf3]),
        "ElevenLabs returned an unexpected streamed encoding"
    );
}

#[derive(Clone)]
struct PublishedFixture {
    records: mpsc::UnboundedSender<Value>,
    voice_attempts: Arc<AtomicUsize>,
    stream_attempts: Arc<AtomicUsize>,
}

async fn published_speech(
    State(fixture): State<PublishedFixture>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    fixture.records.send(json!({"uri":uri.to_string(),"key":headers["xi-api-key"].to_str().unwrap(),"body":body})).unwrap();
    if body["text"] == "rust refused" {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"detail":{"message":"rust-private-fixture"}})),
        )
            .into_response();
    }
    if uri.path().ends_with("/stream")
        && fixture.stream_attempts.fetch_add(1, Ordering::Relaxed) % 2 == 0
    {
        return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "0")]).into_response();
    }
    FIXTURE_AUDIO.into_response()
}

async fn published_voices(State(fixture): State<PublishedFixture>, headers: HeaderMap) -> Response {
    fixture
        .records
        .send(json!({"uri":"/v1/voices","key":headers["xi-api-key"].to_str().unwrap()}))
        .unwrap();
    match fixture.voice_attempts.fetch_add(1, Ordering::Relaxed) % 3 {
        0 => (StatusCode::SERVICE_UNAVAILABLE, [(header::RETRY_AFTER, "0")]).into_response(),
        1 => (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "0")]).into_response(),
        _ => Json(json!({"voices":[
            {"voice_id":"rust-stock","name":"Rust stock","category":"premade","labels":{"accent":"test"},"preview_url":"https://example.test/rust-stock.mp3"},
            {"voice_id":"rust-minimal","name":"Rust minimal"}
        ]})).into_response(),
    }
}

#[tokio::test]
#[ignore = "requires the pinned public ElevenLabs provider"]
async fn elevenlabs_matches_published_speech_streaming_and_voice_contracts() {
    let (send, mut records) = mpsc::unbounded_channel();
    let app = Router::new()
        .route("/v1/text-to-speech/{voice}", post(published_speech))
        .route("/v1/text-to-speech/{voice}/stream", post(published_speech))
        .route("/v1/voices", get(published_voices))
        .with_state(PublishedFixture {
            records: send,
            voice_attempts: Default::default(),
            stream_attempts: Default::default(),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let node_url = base_url.clone();
    let node = tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/elevenlabs-reference.mjs"
            ))
            .arg(
                std::env::var_os("MOLECULE_TEST_ELEVENLABS_JS_MODULE")
                    .expect("configure the published ElevenLabs package path"),
            )
            .arg(node_url)
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(
        node.status.success(),
        "published ElevenLabs fixture failed: {}",
        String::from_utf8_lossy(&node.stderr)
    );
    let node: Value = serde_json::from_slice(&node.stdout).unwrap();
    let published_requests: Vec<_> = std::iter::from_fn(|| records.try_recv().ok()).collect();
    assert_eq!(published_requests.len(), 18);

    let provider = ElevenLabs::new(
        "rust-speech-fixture",
        Options {
            base_url,
            ..Options::default()
        },
    )
    .unwrap();
    let mut speech = Vec::new();
    for format in [
        None,
        Some("mp3_44100_192"),
        Some("mp3_22050_32"),
        Some("pcm_16000"),
        Some("pcm_22050"),
        Some("pcm_24000"),
        Some("pcm_44100"),
        Some("ulaw_8000"),
        Some("opus"),
        Some("aac"),
        Some("flac"),
        Some("pcm_rust_unknown"),
    ] {
        speech.push(
            provider
                .synthesize(&SpeechParams {
                    text: "rust full speech fixture".into(),
                    output_format: format.map(str::to_owned),
                    ..SpeechParams::default()
                })
                .await
                .unwrap(),
        );
    }
    assert_eq!(json!(speech), node["speech"]);
    let chunks = provider
        .stream(&SpeechParams {
            text: "rust streaming fixture".into(),
            voice_id: "rust-voice/a".into(),
            model: Some("rust-model".into()),
            output_format: Some("pcm_16000".into()),
            stability: Some(0.2),
            similarity_boost: Some(0.4),
            style: Some(0.1),
            use_speaker_boost: Some(false),
            speed: Some(1.05),
            language_code: Some("en".into()),
        })
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(json!(chunks.concat()), node["stream"]);
    assert!(matches!(
        provider
            .synthesize(&SpeechParams {
                text: "rust refused".into(),
                ..SpeechParams::default()
            })
            .await,
        Err(HttpError::Rejected(401))
    ));
    assert_eq!(json!(provider.list_voices().await.unwrap()), node["voices"]);
    assert_eq!(provider.name(), node["name"]);
    let rust_requests: Vec<_> = std::iter::from_fn(|| records.try_recv().ok()).collect();
    assert_eq!(rust_requests, published_requests);

    let definitions = Definitions::default();
    ElevenLabs::register_secrets(&definitions);
    let key = definitions.get("ELEVENLABS_API_KEY").unwrap();
    assert_eq!(
        json!([{"key":key.key,"description":key.description,"helpUrl":key.help_url,"required":key.required,"example":key.example}]),
        node["secrets"]
    );
    server.abort();
}
