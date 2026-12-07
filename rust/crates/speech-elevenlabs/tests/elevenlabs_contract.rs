use axum::extract::{OriginalUri, State};
use axum::http::{HeaderMap, Uri};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::TryStreamExt;
use molecule_api::ai_speech::{SpeechParams, SpeechProvider};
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
