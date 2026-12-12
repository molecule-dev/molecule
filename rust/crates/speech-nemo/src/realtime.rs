use std::{pin::Pin, time::Duration};

use futures_util::{SinkExt, Stream, StreamExt, stream};
use http::header;
use molecule_api::{
    ai_speech::{AudioStream, TranscriptionWord, pcm::Pcm},
    http::HttpError,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::{net::TcpStream, sync::mpsc, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        protocol::{WebSocketConfig, frame::coding::CloseCode},
    },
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
    let mut resampler = Pcm::new(options.sample_rate)?;
    let mut block = Vec::new();
    loop {
        tokio::select! {
            message=socket.next()=>{
                let Some(frame)=message else {return Ok(());};
                let frame=frame.map_err(|_|HttpError::Unavailable)?;
                match publish(frame,send).await? {
                    FrameOutcome::Continue | FrameOutcome::Final => {}
                    FrameOutcome::NormalClose => return Ok(()),
                }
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
    resampler.finish_complete_samples(&mut block);
    blocks(&mut socket, &mut block).await?;
    let usable = block.len() - (block.len() % 2);
    if usable > 0 {
        socket
            .send(Message::Binary(block[..usable].to_vec().into()))
            .await
            .map_err(|_| HttpError::Unavailable)?;
    }
    send_json(&mut socket, json!({"type":"input_audio_buffer.commit"})).await?;
    timeout(options.final_timeout, async {
        while let Some(frame) = socket.next().await {
            match publish(frame.map_err(|_| HttpError::Unavailable)?, send).await? {
                FrameOutcome::Final => {
                    let _ = socket.close(None).await;
                    return Ok(());
                }
                FrameOutcome::NormalClose => return Ok(()),
                FrameOutcome::Continue => {}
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
        match parse_message(frame)? {
            ParsedFrame::Json(value) if value["type"] == "session.created" => {
                if let Some(mut update) = update {
                    if !update.is_object() {
                        return Err(HttpError::InvalidConfiguration);
                    }
                    update["type"] = json!("session.update");
                    send_json(socket, update).await?;
                }
                return Ok(());
            }
            ParsedFrame::Json(_) | ParsedFrame::Ignore => {}
            ParsedFrame::NormalClose => return Err(HttpError::Unavailable),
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

enum FrameOutcome {
    Continue,
    Final,
    NormalClose,
}

enum ParsedFrame {
    Json(Value),
    Ignore,
    NormalClose,
}

async fn publish(
    frame: Message,
    send: &mpsc::Sender<Result<TranscriptionEvent>>,
) -> Result<FrameOutcome> {
    let value = match parse_message(frame)? {
        ParsedFrame::Json(value) => value,
        ParsedFrame::Ignore => return Ok(FrameOutcome::Continue),
        ParsedFrame::NormalClose => return Ok(FrameOutcome::NormalClose),
    };
    let kind = value["type"].as_str().unwrap_or_default();
    let outcome = match kind {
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
            FrameOutcome::Continue
        }
        "conversation.item.input_audio_transcription.completed" => {
            let text = value["transcript"]
                .as_str()
                .or_else(|| value["text"].as_str())
                .unwrap_or_default()
                .to_owned();
            let words = value
                .get("words")
                .filter(|words| words.is_array())
                .and_then(|words| serde_json::from_value::<Vec<RawWord>>(words.clone()).ok())
                .map(map_words)
                .unwrap_or_default();
            send.send(Ok(TranscriptionEvent::Final { text, words }))
                .await
                .map_err(|_| HttpError::Unavailable)?;
            FrameOutcome::Final
        }
        _ => FrameOutcome::Continue,
    };
    Ok(outcome)
}

fn parse_message(frame: Message) -> Result<ParsedFrame> {
    let value: Value = match frame {
        Message::Text(text) => match serde_json::from_str::<Value>(&text) {
            Ok(value) if value.is_object() => value,
            _ => return Ok(ParsedFrame::Ignore),
        },
        Message::Close(Some(close)) if close.code == CloseCode::Normal => {
            return Ok(ParsedFrame::NormalClose);
        }
        Message::Close(_) => return Err(HttpError::Unavailable),
        _ => return Ok(ParsedFrame::Ignore),
    };
    if value["type"] == "error" || value.get("error").is_some_and(|error| !error.is_null()) {
        return Err(HttpError::InvalidResponse);
    }
    Ok(ParsedFrame::Json(value))
}
