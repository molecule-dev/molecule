use std::{num::NonZeroUsize, time::Duration};

use molecule_api::http::HttpError;
use serde_json::value::RawValue;
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::AbortHandle,
    time,
};

use super::Ingest;

const MAX_QUEUED_EVENTS: usize = 1_024;
const MAX_EVENT_BYTES: usize = 64 * 1024;
const MAX_BATCH_BYTES: usize = 512 * 1024;
const SHUTDOWN_DEADLINE: Duration = Duration::from_secs(30);
const RETRY_DELAY: Duration = Duration::from_secs(3);
const MAX_RETRIES: usize = 3;

/// PostHog batch size, periodic flush interval, and maximum queued events.
pub struct BufferOptions {
    pub flush_at: NonZeroUsize,
    /// Maximum wait after an event opens a batch. A zero interval disables timed flushes.
    pub flush_interval: Duration,
    pub queue_capacity: NonZeroUsize,
}

impl Default for BufferOptions {
    fn default() -> Self {
        Self {
            flush_at: NonZeroUsize::new(20).expect("positive PostHog batch size"),
            flush_interval: Duration::from_secs(10),
            queue_capacity: NonZeroUsize::new(MAX_QUEUED_EVENTS)
                .expect("positive PostHog capacity"),
        }
    }
}

type Outcome = Result<(), HttpError>;

enum Command {
    Record(Box<RawValue>),
    Flush(oneshot::Sender<Outcome>),
}

pub(super) struct Buffered {
    commands: mpsc::Sender<Command>,
    stopping: watch::Sender<bool>,
    outcome: watch::Receiver<Option<Outcome>>,
    abort: AbortHandle,
}

impl Buffered {
    pub(super) fn new(ingest: Ingest, settings: BufferOptions) -> Result<Self, HttpError> {
        if settings.queue_capacity.get() > MAX_QUEUED_EVENTS
            || settings.flush_at.get() > MAX_QUEUED_EVENTS
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let runtime =
            tokio::runtime::Handle::try_current().map_err(|_| HttpError::InvalidConfiguration)?;
        let start = time::Instant::now()
            .checked_add(settings.flush_interval)
            .ok_or(HttpError::InvalidConfiguration)?;
        let (commands, receiver) = mpsc::channel(settings.queue_capacity.get());
        let (stopping, stop) = watch::channel(false);
        let (finished, outcome) = watch::channel(None);
        let worker = runtime.spawn(async move {
            let result = run(ingest, receiver, stop, settings, start).await;
            finished.send_replace(Some(result));
        });
        Ok(Self {
            commands,
            stopping,
            outcome,
            abort: worker.abort_handle(),
        })
    }

    pub(super) fn send(&self, event: Box<RawValue>) -> Outcome {
        if event.get().len() > MAX_EVENT_BYTES {
            return Err(HttpError::InvalidRequest);
        }
        if *self.stopping.borrow() {
            return Err(HttpError::Unavailable);
        }
        self.commands
            .try_send(Command::Record(event))
            .map_err(|_| HttpError::Unavailable)
    }

    pub(super) async fn flush(&self) -> Outcome {
        if *self.stopping.borrow() {
            return self.finished().await;
        }
        let (reply, result) = oneshot::channel();
        if self.commands.send(Command::Flush(reply)).await.is_ok() {
            if let Ok(outcome) = result.await {
                return outcome;
            }
        }
        if *self.stopping.borrow() {
            return self.finished().await;
        }
        Err(HttpError::Unavailable)
    }

    pub(super) async fn shutdown(&self) -> Outcome {
        self.stopping.send_replace(true);
        match time::timeout(SHUTDOWN_DEADLINE, self.finished()).await {
            Ok(result) => result,
            Err(_) => {
                self.abort.abort();
                let _ = self.finished().await;
                Err(HttpError::TimedOut)
            }
        }
    }

    async fn finished(&self) -> Outcome {
        let mut outcome = self.outcome.clone();
        let ready = outcome
            .wait_for(Option::is_some)
            .await
            .map_err(|_| HttpError::Unavailable)?;
        ready.expect("a completed PostHog worker publishes its outcome")
    }
}

#[derive(Default)]
struct Batch {
    events: Vec<Box<RawValue>>,
    bytes: usize,
    failure: Option<HttpError>,
}

impl Batch {
    async fn deliver(&mut self, ingest: &Ingest) {
        if self.events.is_empty() {
            return;
        }
        if let Err(error) = send_with_retries(ingest, &self.events).await {
            self.failure.get_or_insert(error);
        }
        self.events.clear();
        self.bytes = 0;
    }

    fn result(&mut self) -> Outcome {
        self.failure.take().map_or(Ok(()), Err)
    }
}

async fn send_with_retries(ingest: &Ingest, events: &[Box<RawValue>]) -> Outcome {
    let mut remaining = MAX_RETRIES;
    loop {
        match ingest.send(events).await {
            Err(
                HttpError::Unavailable
                | HttpError::TimedOut
                | HttpError::Rejected(408 | 429 | 500..=599),
            ) if remaining > 0 => {
                remaining -= 1;
                time::sleep(RETRY_DELAY).await;
            }
            result => return result,
        }
    }
}

async fn run(
    ingest: Ingest,
    mut receiver: mpsc::Receiver<Command>,
    mut stop: watch::Receiver<bool>,
    settings: BufferOptions,
    start: time::Instant,
) -> Outcome {
    let timer = time::sleep_until(start);
    tokio::pin!(timer);
    let timed = !settings.flush_interval.is_zero();
    let mut batch = Batch::default();
    let mut closing = false;
    loop {
        tokio::select! {
            _ = stop.changed(), if !closing => {
                receiver.close();
                closing = true;
            }
            command = receiver.recv() => match command {
                Some(Command::Record(event)) => {
                    let bytes = event.get().len() + 1;
                    if batch.bytes + bytes > MAX_BATCH_BYTES {
                        batch.deliver(&ingest).await;
                    }
                    if timed && batch.events.is_empty()
                        && let Some(deadline) = time::Instant::now().checked_add(settings.flush_interval)
                    {
                        timer.as_mut().reset(deadline);
                    }
                    batch.events.push(event);
                    batch.bytes += bytes;
                    if batch.events.len() >= settings.flush_at.get() {
                        batch.deliver(&ingest).await;
                    }
                }
                Some(Command::Flush(reply)) => {
                    batch.deliver(&ingest).await;
                    if !reply.is_closed() {
                        let outcome = batch.result();
                        if let Err(Err(error)) = reply.send(outcome) {
                            batch.failure = Some(error);
                        }
                    }
                }
                None => break,
            },
            _ = &mut timer, if timed && !closing && !batch.events.is_empty() => batch.deliver(&ingest).await,
        }
    }
    batch.deliver(&ingest).await;
    batch.result()
}
