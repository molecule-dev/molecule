use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use futures_util::StreamExt;
use molecule_api::{
    ai_speech::{
        SpeechParams, SpeechProvider, SpeechRecording, SynthesisParams, TimestampGranularity,
        TranscribeParams, TranscriptionFormat, TtsAudioFormat,
    },
    ai_translation::{Formality, LanguageType, Text, TranslateParams, Translator},
    http::HttpError,
};
use molecule_api_hosted_ai::{
    GatewayConfig, MAX_SYNTHESIS_CHARS, MAX_TRANSCRIPTION_BYTES, Speech, SpeechConfig, Translation,
};
use serde_json::{Value, json};

const TOKEN: &str = "rust-hosted-gateway-fixture";
type Observed = Arc<Mutex<Vec<(&'static str, Value)>>>;

#[tokio::test]
async fn hosted_translation_preserves_wire_order_and_tracks_accepted_characters() {
    let fixture = GatewayFixture::new().await;
    let provider = Translation::new(Some(TOKEN), fixture.gateway()).unwrap();
    let mut request = TranslateParams::new(
        Text::Many(vec!["Rust 🦀".into(), "Rust model".into()]),
        "et",
    );
    request.source_lang = Some("en".into());
    request.formality = Some(Formality::More);
    request.context = Some("Rust inventory and billing".into());
    request.protect = vec!["Rust".into(), "Rust".into()];
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(result.translations.len(), 2);
    assert_eq!(result.translations[0].text, "Rust 🦀");
    assert_eq!(result.translations[1].detected_source_lang, "en");
    let count: u64 = request
        .text
        .as_slice()
        .iter()
        .map(|text| text.encode_utf16().count() as u64)
        .sum();
    assert_eq!(provider.usage().await.unwrap().character_count, count);
    assert_eq!(provider.usage().await.unwrap().character_limit, None);
    let observed = fixture.requests.lock().unwrap()[0].1.clone();
    assert_eq!(
        observed,
        json!({
            "text":["Rust 🦀","Rust model"], "targetLang":"et", "sourceLang":"en",
            "context":"Rust inventory and billing", "protect":["Rust","Rust"],
        })
    );
    let source = provider
        .supported_languages(Some(LanguageType::Source))
        .await
        .unwrap();
    let target = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap();
    assert_eq!(source, target);
    assert!(
        source
            .iter()
            .any(|item| item.language == "et" && item.name == "Estonian")
    );
    assert!(
        source
            .iter()
            .any(|item| item.language == "pt-BR" && item.name == "Brazilian Portuguese")
    );

    for (language, status, key) in [
        (
            "budget",
            HttpError::Rejected(402),
            Some("broker.error.budgetExceeded"),
        ),
        ("untrusted", HttpError::Rejected(502), None),
        ("redirect", HttpError::Rejected(307), None),
        ("incomplete", HttpError::InvalidResponse, None),
    ] {
        request.target_lang = language.to_owned();
        let failure = provider.translate_text(&request).await.unwrap_err();
        assert_eq!(failure.kind, status);
        assert_eq!(failure.error_key.as_deref(), key);
        assert!(!failure.to_string().contains("rust-untrusted-body"));
    }
    assert_eq!(provider.usage().await.unwrap().character_count, count);
    let one = TranslateParams::new(Text::One("Rust single".into()), "et");
    assert_eq!(
        provider.translate(&one).await.unwrap().translations[0].text,
        "Rust single"
    );
    assert_eq!(provider.usage().await.unwrap().character_count, count + 11);
    let unconfigured = Translation::new(None, fixture.gateway()).unwrap();
    let calls_before = fixture.requests.lock().unwrap().len();
    assert_eq!(
        unconfigured
            .translate_text(&request)
            .await
            .unwrap_err()
            .error_key
            .as_deref(),
        Some("aiTranslationMolecule.error.missingKey")
    );
    assert_eq!(fixture.requests.lock().unwrap().len(), calls_before);
    assert!(
        Translation::new(
            Some(TOKEN),
            GatewayConfig {
                services_url: "http://example.test".into(),
                ..GatewayConfig::default()
            }
        )
        .is_err()
    );
}

#[tokio::test]
async fn hosted_speech_encodes_audio_options_and_preserves_broker_errors() {
    let fixture = GatewayFixture::new().await;
    let provider = Speech::new(
        Some(TOKEN),
        SpeechConfig {
            gateway: fixture.gateway(),
            default_voice: "nova".into(),
            default_model: "tts-1-hd".into(),
        },
    )
    .unwrap();
    let options = SynthesisParams {
        input: "Rust synthesis".into(),
        voice: None,
        model: None,
        response_format: Some(TtsAudioFormat::Mp3),
        speed: Some(1.2),
        instructions: Some("Rust unsupported instructions".into()),
    };
    let audio = provider.synthesize_text(&options).await.unwrap();
    assert_eq!(audio.audio, b"rust-tts");
    assert_eq!(audio.content_type, "audio/mpeg");
    let wire = fixture.requests.lock().unwrap()[0].1.clone();
    assert_eq!(
        wire,
        json!({"input":"Rust synthesis","voice":"nova","model":"tts-1-hd","responseFormat":"mp3","speed":1.2})
    );
    let params = SpeechParams {
        text: "Rust synthesis".into(),
        voice_id: "alloy".into(),
        ..SpeechParams::default()
    };
    let mut stream = provider.stream(&params).await.unwrap();
    assert_eq!(stream.next().await.unwrap().unwrap(), b"rust-tts");
    assert!(stream.next().await.is_none());
    let voices = provider.list_voices().await.unwrap();
    assert!(voices.iter().any(|voice| voice.voice_id == "alloy"));

    let mut recording = TranscribeParams {
        recording: SpeechRecording {
            audio: b"rust-audio".to_vec(),
            filename: Some("rust-sample.wav".into()),
            model: Some("whisper-1".into()),
            prompt: Some("Rust prompt".into()),
            response_format: Some(TranscriptionFormat::Text),
            ..SpeechRecording::default()
        },
        language: Some("et".into()),
        timestamp_granularity: Some(TimestampGranularity::Word),
        ..TranscribeParams::default()
    };
    let transcription = provider.transcribe(&recording).await.unwrap();
    assert_eq!(transcription.text, "Rust audible text");
    assert_eq!(transcription.language.as_deref(), Some("et"));
    assert_eq!(transcription.segments.unwrap()[0].end, 1.25);
    let wire = fixture.requests.lock().unwrap()[2].1.clone();
    assert_eq!(
        wire,
        json!({
            "audio":"cnVzdC1hdWRpbw==","filename":"rust-sample.wav","model":"whisper-1",
            "language":"et","prompt":"Rust prompt",
        })
    );
    let calls_before = fixture.requests.lock().unwrap().len();
    recording
        .recording
        .audio
        .resize(MAX_TRANSCRIPTION_BYTES + 1, 1);
    let too_large = provider.transcribe_audio(&recording).await.err().unwrap();
    assert_eq!(too_large.kind, HttpError::Rejected(413));
    assert_eq!(
        too_large.error_key.as_deref(),
        Some("hostedServices.error.inputTooLarge")
    );
    let too_long = provider
        .synthesize_audio(&SpeechParams {
            text: "x".repeat(MAX_SYNTHESIS_CHARS + 1),
            ..params.clone()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(too_long.kind, HttpError::Rejected(413));
    assert_eq!(fixture.requests.lock().unwrap().len(), calls_before);
    let denied = provider
        .synthesize_audio(&SpeechParams {
            text: "Rust refused".into(),
            ..params.clone()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(denied.kind, HttpError::Rejected(503));
    assert_eq!(
        denied.error_key.as_deref(),
        Some("hostedServices.error.serviceUnavailable")
    );
    let malformed = provider
        .synthesize_audio(&SpeechParams {
            text: "Rust malformed".into(),
            ..params.clone()
        })
        .await
        .err()
        .unwrap();
    assert_eq!(malformed.kind, HttpError::InvalidResponse);
    let no_key = Speech::new(
        None,
        SpeechConfig {
            gateway: fixture.gateway(),
            ..SpeechConfig::default()
        },
    )
    .unwrap();
    let missing = no_key.synthesize_audio(&params).await.err().unwrap();
    assert_eq!(
        missing.error_key.as_deref(),
        Some("hostedServices.error.tokenInvalid")
    );
}

struct GatewayFixture {
    base: String,
    requests: Observed,
    task: tokio::task::JoinHandle<()>,
}

impl GatewayFixture {
    async fn new() -> Self {
        let requests = Observed::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/api/v1/services/", listener.local_addr().unwrap());
        let router = Router::new()
            .route("/api/v1/services/translation/translate", post(translate))
            .route("/api/v1/services/speech/synthesize", post(synthesize))
            .route("/api/v1/services/speech/transcribe", post(transcribe))
            .route("/wrong", post(wrong))
            .with_state(requests.clone());
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self {
            base,
            requests,
            task,
        }
    }

    fn gateway(&self) -> GatewayConfig {
        GatewayConfig {
            services_url: self.base.clone(),
            timeout: Duration::from_secs(3),
        }
    }
}

impl Drop for GatewayFixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn record(state: &Observed, name: &'static str, headers: &HeaderMap, body: Value) {
    let authorized = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    assert!(authorized == Some("Bearer rust-hosted-gateway-fixture"));
    state.lock().unwrap().push((name, body));
}

async fn translate(
    State(state): State<Observed>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    record(&state, "translate", &headers, body.clone());
    match body["targetLang"].as_str().unwrap() {
        "budget" => (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({"error":"rust-untrusted-body","errorKey":"broker.error.budgetExceeded"})),
        )
            .into_response(),
        "untrusted" => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"errorKey":"rust-untrusted-body"})),
        )
            .into_response(),
        "redirect" => (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, HeaderValue::from_static("/wrong"))],
        )
            .into_response(),
        "incomplete" => Json(json!({"translations":[]})).into_response(),
        _ => {
            let texts = body["text"]
                .as_array()
                .map(|items| items.iter().collect::<Vec<_>>())
                .unwrap_or_else(|| vec![&body["text"]])
                .into_iter()
                .map(|text| json!({"text":text,"detectedSourceLang":"en"}))
                .collect::<Vec<_>>();
            Json(json!({"translations":texts})).into_response()
        }
    }
}

async fn synthesize(
    State(state): State<Observed>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    record(&state, "synthesize", &headers, body.clone());
    match body["input"].as_str().unwrap() {
        "Rust refused" => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"errorKey":"hostedServices.error.serviceUnavailable"})),
        )
            .into_response(),
        "Rust malformed" => Json(json!({"audio":"??","contentType":"text/html"})).into_response(),
        _ => Json(json!({"audio":"cnVzdC10dHM=","contentType":"audio/mpeg"})).into_response(),
    }
}

async fn transcribe(
    State(state): State<Observed>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    record(&state, "transcribe", &headers, body);
    Json(json!({
        "text":"Rust audible text","language":"et","duration":1.25,
        "segments":[{"id":0,"start":0.0,"end":1.25,"text":"Rust audible text"}],
    }))
    .into_response()
}

async fn wrong() -> StatusCode {
    panic!("hosted client followed an unexpected redirect")
}
