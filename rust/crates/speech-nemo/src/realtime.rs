use std::{pin::Pin, time::Duration};

use futures_util::{SinkExt, Stream, StreamExt, stream};
use http::header;
use molecule_api::{
    ai_speech::{AudioStream, TranscriptionWord},
    http::HttpError,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::{net::TcpStream, sync::mpsc, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};

use crate::{NemoSpeech, RawWord, Result, SAMPLE_RATE, map_words};

const BLOCK_BYTES: usize = 3200;
const MAX_PCM_CHUNK: usize = 64 * 1024;
const MAX_FRAME: usize = 2 * 1024 * 1024;
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Clone, Copy, Debug)]
pub struct RealtimeOptions {
    pub sample_rate: u32,
    pub final_timeout: Duration,
}

impl Default for RealtimeOptions {
    fn default() -> Self {
        Self {
            sample_rate: SAMPLE_RATE,
            final_timeout: Duration::from_secs(30),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TranscriptionEvent {
    Partial {
        text: String,
    },
    Final {
        text: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        words: Vec<TranscriptionWord>,
    },
}

pub type TranscriptionStream = Pin<Box<dyn Stream<Item = Result<TranscriptionEvent>> + Send>>;

impl NemoSpeech {
    pub async fn transcribe_stream(
        &self,
        audio: AudioStream,
        options: RealtimeOptions,
    ) -> Result<TranscriptionStream> {
        if !(1000..=384_000).contains(&options.sample_rate) || options.final_timeout.is_zero() {
            return Err(HttpError::InvalidRequest);
        }
        let mut request = self
            .websocket
            .as_str()
            .into_client_request()
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if let Some(authorization) = &self.authorization {
            request
                .headers_mut()
                .insert(header::AUTHORIZATION, authorization.clone());
        }
        let configure = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME))
            .max_frame_size(Some(MAX_FRAME));
        let (socket, _) = timeout(
            options.final_timeout,
            connect_async_with_config(request, Some(configure), false),
        )
        .await
        .map_err(|_| HttpError::TimedOut)?
        .map_err(|_| HttpError::Unavailable)?;
        let update = self.session_update.clone();
        let (send, receiver) = mpsc::channel(16);
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _=send.closed()=>{},
                result=drive(socket,audio,options,update,&send)=>{
                    if let Err(error)=result {
                        let _=send.send(Err(error)).await;
                    }
                }
            }
        });
        Ok(Box::pin(stream::unfold(receiver, |mut receiver| async {
            receiver.recv().await.map(|event| (event, receiver))
        })))
    }
}

async fn drive(
    mut socket: Socket,
    mut audio: AudioStream,
    options: RealtimeOptions,
    update: Option<Value>,
    send: &mpsc::Sender<Result<TranscriptionEvent>>,
) -> Result<()> {
    timeout(options.final_timeout, initial(&mut socket, update))
        .await
        .map_err(|_| HttpError::TimedOut)??;
    let mut resampler = Pcm::new(options.sample_rate);
    let mut block = Vec::new();
    loop {
        tokio::select! {
            message=socket.next()=>{
                let frame=message.ok_or(HttpError::Unavailable)?.map_err(|_|HttpError::Unavailable)?;
                publish(frame,send).await?;
            }
            chunk=audio.next()=>{
                let Some(chunk)=chunk else {break;};
                let chunk=chunk?;
                if chunk.len()>MAX_PCM_CHUNK {
                    return Err(HttpError::InvalidRequest);
                }
                resampler.push(&chunk,&mut block);
                blocks(&mut socket,&mut block).await?;
            }
        }
    }
    resampler.finish(&mut block)?;
    blocks(&mut socket, &mut block).await?;
    if !block.is_empty() {
        socket
            .send(Message::Binary(block.into()))
            .await
            .map_err(|_| HttpError::Unavailable)?;
    }
    send_json(&mut socket, json!({"type":"input_audio_buffer.commit"})).await?;
    timeout(options.final_timeout, async {
        while let Some(frame) = socket.next().await {
            if publish(frame.map_err(|_| HttpError::Unavailable)?, send).await? {
                let _ = socket.close(None).await;
                return Ok(());
            }
        }
        Err(HttpError::Unavailable)
    })
    .await
    .map_err(|_| HttpError::TimedOut)?
}

async fn initial(socket: &mut Socket, update: Option<Value>) -> Result<()> {
    while let Some(frame) = socket.next().await {
        let frame = frame.map_err(|_| HttpError::Unavailable)?;
        if let Some(value) = message(frame)? {
            if value["type"] == "session.created" {
                if let Some(mut update) = update {
                    if !update.is_object() {
                        return Err(HttpError::InvalidConfiguration);
                    }
                    update["type"] = json!("session.update");
                    send_json(socket, update).await?;
                }
                return Ok(());
            }
        }
    }
    Err(HttpError::Unavailable)
}

async fn blocks(socket: &mut Socket, buffer: &mut Vec<u8>) -> Result<()> {
    let end = buffer.len() / BLOCK_BYTES * BLOCK_BYTES;
    for bytes in buffer[..end].chunks_exact(BLOCK_BYTES) {
        socket
            .send(Message::Binary(bytes.to_vec().into()))
            .await
            .map_err(|_| HttpError::Unavailable)?;
    }
    buffer.drain(..end);
    Ok(())
}

async fn send_json(socket: &mut Socket, value: Value) -> Result<()> {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .map_err(|_| HttpError::Unavailable)
}

async fn publish(frame: Message, send: &mpsc::Sender<Result<TranscriptionEvent>>) -> Result<bool> {
    let Some(value) = message(frame)? else {
        return Ok(false);
    };
    let kind = value["type"].as_str().unwrap_or_default();
    let final_event = match kind {
        "conversation.item.input_audio_transcription.delta" => {
            if let Some(text) = value["delta"]
                .as_str()
                .or_else(|| value["text"].as_str())
                .filter(|text| !text.is_empty())
            {
                send.send(Ok(TranscriptionEvent::Partial { text: text.into() }))
                    .await
                    .map_err(|_| HttpError::Unavailable)?;
            }
            false
        }
        "conversation.item.input_audio_transcription.completed" => {
            let text = value["transcript"]
                .as_str()
                .or_else(|| value["text"].as_str())
                .unwrap_or_default()
                .to_owned();
            let words = value
                .get("words")
                .map(|words| serde_json::from_value::<Vec<RawWord>>(words.clone()))
                .transpose()
                .map_err(|_| HttpError::InvalidResponse)?
                .map(map_words)
                .unwrap_or_default();
            send.send(Ok(TranscriptionEvent::Final { text, words }))
                .await
                .map_err(|_| HttpError::Unavailable)?;
            true
        }
        _ => false,
    };
    Ok(final_event)
}

fn message(frame: Message) -> Result<Option<Value>> {
    let value: Value = match frame {
        Message::Text(text) => {
            serde_json::from_str(&text).map_err(|_| HttpError::InvalidResponse)?
        }
        Message::Close(_) => return Err(HttpError::Unavailable),
        _ => return Ok(None),
    };
    if value["type"] == "error" || value.get("error").is_some() {
        return Err(HttpError::InvalidResponse);
    }
    Ok(Some(value))
}

struct Pcm {
    input_rate: u64,
    samples: u64,
    next: u64,
    previous: Option<i16>,
    carry: Option<u8>,
}

impl Pcm {
    fn new(rate: u32) -> Self {
        Self {
            input_rate: u64::from(rate),
            samples: 0,
            next: 0,
            previous: None,
            carry: None,
        }
    }

    fn push(&mut self, bytes: &[u8], out: &mut Vec<u8>) {
        let mut remaining = bytes;
        if let Some(first) = self.carry {
            let Some((second, rest)) = remaining.split_first() else {
                return;
            };
            self.carry = None;
            self.sample(i16::from_le_bytes([first, *second]), out);
            remaining = rest;
        }
        let chunks = remaining.chunks_exact(2);
        self.carry = chunks.remainder().first().copied();
        for sample in chunks {
            self.sample(i16::from_le_bytes([sample[0], sample[1]]), out);
        }
    }

    fn sample(&mut self, sample: i16, out: &mut Vec<u8>) {
        let scale = u64::from(SAMPLE_RATE);
        if let Some(previous) = self.previous {
            let base = (self.samples - 1) * scale;
            let end = self.samples * scale;
            while self.next < end {
                let fraction = (self.next - base) as f64 / scale as f64;
                let value =
                    f64::from(previous) + (f64::from(sample) - f64::from(previous)) * fraction;
                out.extend_from_slice(&((value + 0.5).floor() as i16).to_le_bytes());
                self.next += self.input_rate;
            }
        }
        self.samples += 1;
        self.previous = Some(sample);
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<()> {
        if self.carry.is_some() {
            return Err(HttpError::InvalidRequest);
        }
        if let Some(previous) = self.previous {
            let end = self.samples * u64::from(SAMPLE_RATE);
            while self.next < end {
                out.extend_from_slice(&previous.to_le_bytes());
                self.next += self.input_rate;
            }
        }
        Ok(())
    }
}
