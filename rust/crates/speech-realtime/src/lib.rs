//! Native WebSocket adapters for self-hosted realtime speech servers.

mod audio8;
mod confucius4;

pub use audio8::{
    Audio8, Audio8Config, Audio8Language, DEFAULT_AUDIO8_MODEL, DEFAULT_AUDIO8_REALTIME_URL,
    DEFAULT_TARGET_DELAY_MS, target_delay,
};
pub use confucius4::{
    CLOSE_BAD_SECRET_KEY, CONFUCIUS4_EOS, Confucius4, Confucius4Config, DEFAULT_CONFUCIUS4_WS_URL,
    MAX_SYSTEM_PROMPT_CHARS,
};

use std::{pin::Pin, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, Stream, StreamExt, stream};
use molecule_api::{
    ai_speech::{
        AudioStream, TranscribeStreamParams, TranscriptionStream as CoreTranscriptionStream,
        TranscriptionStreamEvent, map_transcription_stream,
        pcm::{Pcm, SAMPLE_RATE, target_wave},
    },
    http::HttpError,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::{net::TcpStream, sync::mpsc, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};
use tokio_util::sync::CancellationToken;
use url::{Host, Url};

type Result<T> = std::result::Result<T, HttpError>;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Publisher = mpsc::Sender<Result<TranscriptionEvent>>;
const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
const MAX_PCM_CHUNK: usize = 64 * 1024;
const MAX_TRANSCRIPT_BYTES: usize = 1024 * 1024;
pub const DEFAULT_FINAL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub struct StreamOptions {
    pub sample_rate: u32,
    pub language: Option<String>,
    pub model: Option<String>,
    pub prompt: Option<String>,
    pub cancellation: CancellationToken,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            sample_rate: SAMPLE_RATE,
            language: None,
            model: None,
            prompt: None,
            cancellation: CancellationToken::new(),
        }
    }
}

impl StreamOptions {
    fn from_core(params: TranscribeStreamParams) -> Self {
        Self {
            sample_rate: params.sample_rate_hz().get(),
            language: params.language,
            model: params.model,
            prompt: params.prompt,
            cancellation: params.cancellation,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum TranscriptionEvent {
    Partial { text: String },
    Delta { text: String },
    Final { text: String },
    TurnEnd,
}

pub type TranscriptionStream = Pin<Box<dyn Stream<Item = Result<TranscriptionEvent>> + Send>>;

fn core_stream(
    events: TranscriptionStream,
    cancellation: CancellationToken,
) -> CoreTranscriptionStream {
    map_transcription_stream(events, cancellation, |event| match event {
        TranscriptionEvent::Partial { text } => TranscriptionStreamEvent::Partial { text },
        TranscriptionEvent::Delta { text } => TranscriptionStreamEvent::Delta { text },
        TranscriptionEvent::Final { text } => TranscriptionStreamEvent::Final { text, words: None },
        TranscriptionEvent::TurnEnd => TranscriptionStreamEvent::TurnEnd,
    })
}

fn endpoint(url: &str) -> Result<Url> {
    let url = Url::parse(url).map_err(|_| HttpError::InvalidConfiguration)?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "wss" || (url.scheme() == "ws" && loopback(&url)))
    {
        return Err(HttpError::InvalidConfiguration);
    }
    Ok(url)
}

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(host)) => host == "localhost",
        Some(Host::Ipv4(address)) => address.is_loopback(),
        Some(Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

fn wav_audio(wav: &[u8]) -> Result<AudioStream> {
    let pcm = target_wave(wav)?;
    let audio = stream::unfold((pcm, 44), |(pcm, offset)| async move {
        if offset >= pcm.len() {
            return None;
        }
        let end = (offset + MAX_PCM_CHUNK).min(pcm.len());
        Some((Ok(pcm[offset..end].to_vec()), (pcm, end)))
    });
    Ok(Box::pin(audio))
}

trait Protocol: Send + 'static {
    fn opening(&self) -> Vec<Message>;
    fn audio_encoding(&self) -> AudioEncoding;
    fn end(&self) -> Message;
    fn receive(&mut self, frame: Message) -> Result<(Vec<TranscriptionEvent>, bool)>;
}

enum AudioEncoding {
    Base64,
    Binary,
}

impl AudioEncoding {
    fn frame(&self, pcm: &[u8]) -> Message {
        match self {
            Self::Base64 => json_message(&json!({
                "type": "input_audio_buffer.append",
                "audio": STANDARD.encode(pcm),
            })),
            Self::Binary => Message::Binary(pcm.to_vec().into()),
        }
    }
}

async fn connect(
    endpoint: &Url,
    audio: AudioStream,
    options: StreamOptions,
    protocol: impl Protocol,
    block_bytes: usize,
    final_timeout: Duration,
) -> Result<TranscriptionStream> {
    let pcm = Pcm::new(options.sample_rate)?;
    if final_timeout.is_zero() {
        return Err(HttpError::InvalidConfiguration);
    }
    let configure = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let cancel = options.cancellation;
    let socket = tokio::select! {
        _ = cancel.cancelled() => return Ok(Box::pin(stream::empty())),
        connected = timeout(final_timeout, connect_async_with_config(endpoint.as_str(), Some(configure), false)) => {
            connected.map_err(|_| HttpError::TimedOut)?
                .map_err(|_| HttpError::Unavailable)?
                .0
        }
    };
    let (publisher, receiver) = mpsc::channel(16);
    tokio::spawn(async move {
        let result = drive(
            socket,
            audio,
            pcm,
            protocol,
            block_bytes,
            final_timeout,
            cancel,
            &publisher,
        )
        .await;
        if let Err(error) = result {
            let _ = publisher.send(Err(error)).await;
        }
    });
    Ok(Box::pin(stream::unfold(receiver, |mut receiver| async {
        receiver.recv().await.map(|item| (item, receiver))
    })))
}

#[allow(clippy::too_many_arguments)]
async fn drive(
    socket: Socket,
    mut audio: AudioStream,
    mut pcm: Pcm,
    mut protocol: impl Protocol,
    block_size: usize,
    final_timeout: Duration,
    cancel: CancellationToken,
    publisher: &Publisher,
) -> Result<()> {
    let (mut write, mut read) = socket.split();
    let opening = protocol.opening();
    let encoding = protocol.audio_encoding();
    let end = protocol.end();
    let send = async {
        for frame in opening {
            write
                .send(frame)
                .await
                .map_err(|_| HttpError::Unavailable)?;
        }
        let mut buffer = Vec::new();
        while let Some(chunk) = audio.next().await {
            let chunk = chunk?;
            if chunk.len() > molecule_api::ai_speech::pcm::MAX_AUDIO {
                return Err(HttpError::InvalidRequest);
            }
            for slice in chunk.chunks(MAX_PCM_CHUNK) {
                pcm.push(slice, &mut buffer);
                let full_bytes = buffer.len() / block_size * block_size;
                for block in buffer[..full_bytes].chunks_exact(block_size) {
                    write
                        .send(encoding.frame(block))
                        .await
                        .map_err(|_| HttpError::Unavailable)?;
                }
                buffer.drain(..full_bytes);
            }
        }
        pcm.finish_complete_samples(&mut buffer);
        for block in buffer.chunks(block_size) {
            write
                .send(encoding.frame(block))
                .await
                .map_err(|_| HttpError::Unavailable)?;
        }
        write.send(end).await.map_err(|_| HttpError::Unavailable)
    };
    let mut receiver = Box::pin(async {
        while let Some(frame) = read.next().await {
            let (events, done) = protocol.receive(frame.map_err(|_| HttpError::Unavailable)?)?;
            for event in events {
                publisher
                    .send(Ok(event))
                    .await
                    .map_err(|_| HttpError::Unavailable)?;
            }
            if done {
                return Ok(());
            }
        }
        Err(HttpError::Unavailable)
    });
    let result = tokio::select! {
        biased;
        _ = publisher.closed() => Ok(()),
        _ = cancel.cancelled() => Ok(()),
        result = &mut receiver => result,
        sent = send => match sent {
            Ok(()) => tokio::select! {
                biased;
                _ = publisher.closed() => Ok(()),
                _ = cancel.cancelled() => Ok(()),
                waited = timeout(final_timeout, &mut receiver) => waited.unwrap_or(Err(HttpError::TimedOut)),
            },
            Err(HttpError::Unavailable) => {
                // The server may have closed with a structured error or close code (e.g. 4401)
                // while we were still writing audio; let the reader surface that reason first.
                match timeout(Duration::from_millis(500), &mut receiver).await {
                    Ok(received) => received,
                    Err(_) => Err(HttpError::Unavailable),
                }
            }
            Err(error) => Err(error),
        },
    };
    let _ = timeout(Duration::from_secs(1), write.close()).await;
    result
}

fn json_message(value: &Value) -> Message {
    Message::Text(value.to_string().into())
}

fn frame_json(frame: Message) -> Option<Value> {
    let Message::Text(text) = frame else {
        return None;
    };
    serde_json::from_str(&text).ok()
}
