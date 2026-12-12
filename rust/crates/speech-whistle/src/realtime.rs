use std::{pin::Pin, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::BytesMut;
use futures_util::{Stream, StreamExt, stream};
use molecule_api::{
    ai_speech::{
        AudioStream,
        pcm::{Pcm, SAMPLE_RATE},
    },
    http::HttpError,
};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    sync::{OwnedSemaphorePermit, mpsc},
    time::timeout,
};

use super::{Options, Whistle, keywords, language};

const INPUT_BLOCK: usize = SAMPLE_RATE as usize * 2;
const MAX_RESPONSE: usize = 1024 * 1024;
const MAX_TRANSCRIPT: usize = 1024 * 1024;

type Result<T> = std::result::Result<T, HttpError>;
type Sender = mpsc::Sender<Result<TranscriptionEvent>>;

/// Options for a mono, little-endian PCM16 transcription session.
pub struct StreamOptions {
    pub sample_rate: u32,
    pub language: Option<String>,
    pub keywords: Option<String>,
}

impl Default for StreamOptions {
    fn default() -> Self {
        Self {
            sample_rate: SAMPLE_RATE,
            language: None,
            keywords: None,
        }
    }
}

/// Append-only committed text, a replaceable partial, or the full final transcript.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TranscriptionEvent {
    Delta { text: String },
    Partial { text: String },
    Final { text: String },
}

pub type TranscriptionStream = Pin<Box<dyn Stream<Item = Result<TranscriptionEvent>> + Send>>;

impl Whistle {
    /// Transcribe streaming audio with a session that is cancelled when the output is dropped.
    pub fn transcribe_stream(
        &self,
        mut audio: AudioStream,
        settings: StreamOptions,
    ) -> Result<TranscriptionStream> {
        let mut pcm = Pcm::new(settings.sample_rate)?;
        let language = language(
            settings
                .language
                .as_deref()
                .or(self.config.language.as_deref()),
        )?;
        let keywords = keywords(
            settings
                .keywords
                .as_deref()
                .or(self.config.keywords.as_deref()),
        )?
        .map(str::to_owned);
        let runtime = tokio::runtime::Handle::try_current().map_err(|_| HttpError::Unavailable)?;
        let provider = self.clone();
        let (sender, receiver) = mpsc::channel(8);
        runtime.spawn(async move {
            let transcription = async {
                let header = Options {
                    language: language.as_deref(),
                    keywords: keywords.as_deref(),
                    words: false,
                };
                let mut session = Session::new(&provider, header, &sender);
                let mut normalized = Vec::new();
                while let Some(frame) = audio.next().await {
                    let frame = frame?;
                    for bytes in frame.chunks(2048) {
                        normalized.clear();
                        pcm.push(bytes, &mut normalized);
                        session.push(&normalized).await?;
                    }
                }
                normalized.clear();
                pcm.finish_complete_samples(&mut normalized);
                session.push(&normalized).await?;
                session.finish().await
            };
            let result = tokio::select! {
                _ = sender.closed() => return,
                result = transcription => result,
            };
            if let Err(error) = result {
                let _closed = sender.send(Err(error)).await;
            }
        });
        Ok(Box::pin(stream::unfold(
            receiver,
            |mut receiver| async move { receiver.recv().await.map(|event| (event, receiver)) },
        )))
    }
}

struct Session<'a> {
    provider: &'a Whistle,
    header: Options<'a>,
    sender: &'a Sender,
    worker: Option<Worker>,
    bytes: BytesMut,
    text: String,
    previous_partial: String,
}

impl<'a> Session<'a> {
    fn new(provider: &'a Whistle, header: Options<'a>, sender: &'a Sender) -> Self {
        Self {
            provider,
            header,
            sender,
            worker: None,
            bytes: BytesMut::with_capacity(INPUT_BLOCK),
            text: String::new(),
            previous_partial: String::new(),
        }
    }

    async fn push(&mut self, pcm: &[u8]) -> Result<()> {
        self.bytes.extend_from_slice(pcm);
        while self.bytes.len() >= INPUT_BLOCK {
            let block = self.bytes.split_to(INPUT_BLOCK);
            let pass = self.process(&block).await?;
            self.publish(pass, true).await?;
        }
        Ok(())
    }

    async fn process(&mut self, block: &[u8]) -> Result<Pass> {
        if self.worker.is_none() {
            self.worker = Some(Worker::open(self.provider, &self.header).await?);
        }
        self.worker
            .as_mut()
            .ok_or(HttpError::Unavailable)?
            .process(block)
            .await
    }

    async fn publish(&mut self, pass: Pass, partial: bool) -> Result<()> {
        let text = pass.text.trim();
        if !text.is_empty() {
            if self.text.len().saturating_add(text.len()).saturating_add(1) > MAX_TRANSCRIPT {
                return Err(HttpError::InvalidResponse);
            }
            if !self.text.is_empty() {
                self.text.push(' ');
            }
            self.text.push_str(text);
            self.send(TranscriptionEvent::Delta {
                text: text.to_owned(),
            })
            .await?;
        }
        if partial {
            let pending = pass.pending.trim();
            if pending != self.previous_partial {
                self.previous_partial = pending.to_owned();
                if !pending.is_empty() {
                    self.send(TranscriptionEvent::Partial {
                        text: pending.to_owned(),
                    })
                    .await?;
                }
            }
        }
        Ok(())
    }

    async fn finish(mut self) -> Result<()> {
        if !self.bytes.is_empty() {
            let tail = self.bytes.split();
            let pass = self.process(&tail).await?;
            self.publish(pass, false).await?;
        }
        if let Some(worker) = self.worker.take() {
            let final_pass = worker.finish().await?;
            self.publish(final_pass, false).await?;
        }
        if !self.text.is_empty() {
            let text = std::mem::take(&mut self.text);
            self.send(TranscriptionEvent::Final { text }).await?;
        }
        Ok(())
    }

    async fn send(&self, event: TranscriptionEvent) -> Result<()> {
        self.sender
            .send(Ok(event))
            .await
            .map_err(|_| HttpError::Unavailable)
    }
}

#[derive(Deserialize)]
struct Pass {
    text: String,
    pending: String,
}

struct Worker {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    deadline: Duration,
    _permit: OwnedSemaphorePermit,
}

impl Worker {
    async fn open(provider: &Whistle, options: &Options<'_>) -> Result<Self> {
        let assets = provider.ensure_assets().await.map_err(HttpError::from)?;
        let deadline = provider.config.deadline;
        timeout(deadline, async {
            let permit = provider
                .engine
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| HttpError::Unavailable)?;
            let mut child = provider
                .command(&assets, "stream")
                .spawn()
                .map_err(|_| HttpError::Unavailable)?;
            let mut input = child.stdin.take().ok_or(HttpError::Unavailable)?;
            let output = child.stdout.take().ok_or(HttpError::Unavailable)?;
            let options = serde_json::to_vec(options).map_err(|_| HttpError::InvalidRequest)?;
            send_line(&mut input, &options).await?;
            Ok(Self {
                child,
                input,
                output: BufReader::new(output),
                deadline,
                _permit: permit,
            })
        })
        .await
        .map_err(|_| HttpError::TimedOut)?
    }

    async fn process(&mut self, pcm: &[u8]) -> Result<Pass> {
        timeout(self.deadline, async {
            send_line(&mut self.input, STANDARD.encode(pcm).as_bytes()).await?;
            receive_line(&mut self.output).await
        })
        .await
        .map_err(|_| HttpError::TimedOut)?
    }

    async fn finish(self) -> Result<Pass> {
        let Self {
            mut child,
            input,
            mut output,
            deadline,
            _permit,
        } = self;
        drop(input);
        timeout(deadline, async {
            let pass = receive_line(&mut output).await?;
            if !child
                .wait()
                .await
                .map_err(|_| HttpError::Unavailable)?
                .success()
            {
                return Err(HttpError::Unavailable);
            }
            Ok(pass)
        })
        .await
        .map_err(|_| HttpError::TimedOut)?
    }
}

async fn send_line(input: &mut ChildStdin, bytes: &[u8]) -> Result<()> {
    input
        .write_all(bytes)
        .await
        .map_err(|_| HttpError::Unavailable)?;
    input
        .write_all(b"\n")
        .await
        .map_err(|_| HttpError::Unavailable)
}

async fn receive_line(output: &mut BufReader<ChildStdout>) -> Result<Pass> {
    let mut line = Vec::new();
    output
        .take(MAX_RESPONSE as u64 + 1)
        .read_until(b'\n', &mut line)
        .await
        .map_err(|_| HttpError::Unavailable)?;
    if line.last() != Some(&b'\n') || line.len() > MAX_RESPONSE {
        return Err(HttpError::InvalidResponse);
    }
    serde_json::from_slice(&line).map_err(|_| HttpError::InvalidResponse)
}
