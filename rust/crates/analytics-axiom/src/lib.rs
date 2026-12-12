//! Buffered Axiom analytics and structured log ingestion.

use std::num::NonZeroUsize;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::bond::Registry;
use molecule_api::config::CONFIG;
use molecule_api::http::HttpError;
use molecule_api::logger::{Console, Entry, Level, Logger};
use molecule_api::secrets::{SecretValue, environment};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::{AbortHandle, JoinHandle};

use crate::ingest::Ingest;

mod ingest;

const MAX_QUEUE_EVENTS: usize = 10_000;
const MAX_BATCH_EVENTS: usize = 10_000;
const DEFAULT_BATCH_EVENTS: usize = 500;
const DEFAULT_BATCH_BYTES: usize = 1_000_000;
const DEFAULT_QUEUE_BYTES: usize = 32_000_000;

/// Upper bounds for serialized lines in one HTTP request and pending ingestion.
#[derive(Clone, Copy)]
pub struct ByteLimits {
    pub batch: NonZeroUsize,
    pub queued: NonZeroUsize,
}

impl Default for ByteLimits {
    fn default() -> Self {
        Self {
            batch: NonZeroUsize::new(DEFAULT_BATCH_BYTES).expect("positive ingestion batch"),
            queued: NonZeroUsize::new(DEFAULT_QUEUE_BYTES).expect("positive ingestion queue"),
        }
    }
}

/// Axiom credentials, target, request settings, and common event attributes.
pub struct Options {
    pub token: String,
    pub dataset: String,
    pub organization: Option<String>,
    pub api_endpoint: String,
    pub edge_endpoint: Option<String>,
    pub timeout: Duration,
    pub flush_interval: Duration,
    pub queue_size: NonZeroUsize,
    pub batch_size: NonZeroUsize,
    pub stamp: Properties,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            token: String::new(),
            dataset: String::new(),
            organization: None,
            api_endpoint: "https://api.axiom.co".to_owned(),
            edge_endpoint: None,
            timeout: Duration::from_secs(10),
            flush_interval: Duration::from_secs(2),
            queue_size: NonZeroUsize::new(MAX_QUEUE_EVENTS).expect("fixed capacity is nonzero"),
            batch_size: NonZeroUsize::new(DEFAULT_BATCH_EVENTS)
                .expect("fixed batch size is nonzero"),
            stamp: Properties::new(),
        }
    }
}

impl Options {
    /// Read the configured Axiom credentials and optional edge URL.
    pub fn from_env() -> Self {
        Self::read(environment)
    }

    /// Read Axiom and runtime settings from the selected application's configuration bond.
    pub fn from_registry(registry: &Registry) -> Self {
        match registry.get(CONFIG) {
            Some(config) => Self::read(|key| config.get(key)),
            None => Self::from_env(),
        }
    }

    fn read(setting: impl Fn(&str) -> Option<SecretValue>) -> Self {
        let value = |key| setting(key).map(|value| value.expose().to_owned());
        let mut stamp = Properties::new();
        if let Some(env) = value("NODE_ENV").filter(|env| !env.is_empty()) {
            stamp.insert("env".to_owned(), env.into());
        }
        Self {
            token: value("AXIOM_TOKEN").unwrap_or_default(),
            dataset: value("AXIOM_DATASET").unwrap_or_default(),
            organization: value("AXIOM_ORG_ID"),
            edge_endpoint: value("AXIOM_EDGE_URL"),
            stamp,
            ..Self::default()
        }
    }
}

/// Analytics ingestion handle. Disabled instances never make network requests.
pub struct Axiom {
    records: Option<mpsc::Sender<Command>>,
    stamp: Properties,
    lifecycle: Option<IngestLifecycle>,
    bytes: Arc<ByteBudget>,
    dataset: Option<String>,
    transform: Option<Box<EventTransform>>,
}

type EventTransform = dyn Fn(Properties) -> Option<Properties> + Send + Sync;

/// Cumulative ingestion outcomes and the number of events waiting for delivery.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct IngestStats {
    pub queued: usize,
    pub sent: usize,
    pub dropped: usize,
    pub pending: usize,
}

struct IngestLifecycle {
    shutdown: watch::Sender<bool>,
    result: watch::Receiver<Option<Result<(), HttpError>>>,
    abort: AbortHandle,
}

enum Command {
    Event(QueuedLine),
    Flush(oneshot::Sender<Result<(), HttpError>>),
}

struct ByteBudget {
    limits: ByteLimits,
    pending_bytes: AtomicUsize,
    pending_events: AtomicUsize,
    queued: AtomicUsize,
    sent: AtomicUsize,
    dropped: AtomicUsize,
    max_events: usize,
}

impl ByteBudget {
    fn reserve(&self, bytes: usize) -> Result<(), AnalyticsError> {
        let unavailable = AnalyticsError::Transport(HttpError::Unavailable);
        if !reserve_counter(&self.pending_events, 1, self.max_events) {
            return Err(unavailable);
        }
        if !reserve_counter(&self.pending_bytes, bytes, self.limits.queued.get()) {
            self.pending_events.fetch_sub(1, Ordering::Relaxed);
            return Err(unavailable);
        }
        self.queued.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

fn reserve_counter(counter: &AtomicUsize, amount: usize, limit: usize) -> bool {
    let mut pending = counter.load(Ordering::Relaxed);
    while let Some(next) = pending.checked_add(amount).filter(|next| *next <= limit) {
        match counter.compare_exchange_weak(pending, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return true,
            Err(current) => pending = current,
        }
    }
    false
}

struct QueuedLine {
    queued_bytes: usize,
    text: String,
    budget: Arc<ByteBudget>,
    settled: bool,
}

impl QueuedLine {
    fn start_delivery(&mut self) {
        if self.queued_bytes > 0 {
            self.budget
                .pending_bytes
                .fetch_sub(self.queued_bytes, Ordering::Relaxed);
            self.budget.pending_events.fetch_sub(1, Ordering::Relaxed);
            self.queued_bytes = 0;
        }
    }
}

impl Drop for QueuedLine {
    fn drop(&mut self) {
        self.start_delivery();
        if !self.settled {
            self.budget.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// Worker handle that resolves after queued events are delivered and the provider closes.
pub type Worker = JoinHandle<Result<(), HttpError>>;

impl Axiom {
    /// Start a bounded ingestion worker. Check its return value after dropping all handles.
    /// A missing token or dataset leaves ingestion disabled.
    pub fn start(options: Options) -> Result<(Self, Option<Worker>), HttpError> {
        Self::start_with_byte_limits(options, ByteLimits::default())
    }

    /// Start with explicit limits for pending bytes and each outgoing batch.
    pub fn start_with_byte_limits(
        options: Options,
        limits: ByteLimits,
    ) -> Result<(Self, Option<Worker>), HttpError> {
        if limits.batch > limits.queued || limits.queued.get() > DEFAULT_QUEUE_BYTES {
            return Err(HttpError::InvalidConfiguration);
        }
        let bytes = Arc::new(ByteBudget {
            limits,
            pending_bytes: AtomicUsize::new(0),
            pending_events: AtomicUsize::new(0),
            queued: AtomicUsize::new(0),
            sent: AtomicUsize::new(0),
            dropped: AtomicUsize::new(0),
            max_events: options.queue_size.get(),
        });
        if options.token.trim().is_empty() || options.dataset.trim().is_empty() {
            return Ok((
                Self {
                    records: None,
                    stamp: options.stamp,
                    lifecycle: None,
                    bytes,
                    dataset: None,
                    transform: None,
                },
                None,
            ));
        }
        if options.flush_interval.is_zero()
            || options.queue_size.get() > MAX_QUEUE_EVENTS
            || options.batch_size.get() > MAX_BATCH_EVENTS
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let runtime =
            tokio::runtime::Handle::try_current().map_err(|_| HttpError::InvalidConfiguration)?;
        let timer_start = tokio::time::Instant::now()
            .checked_add(options.flush_interval)
            .ok_or(HttpError::InvalidConfiguration)?;
        let ingest = Ingest::new(&options)?;
        let dataset = Some(options.dataset.trim().to_owned());
        let (records, receiver) = mpsc::channel(options.queue_size.get());
        let (shutdown, stopping) = watch::channel(false);
        let (report, result) = watch::channel(None);
        let worker = runtime.spawn(async move {
            let result = run(
                ingest,
                receiver,
                stopping,
                options.batch_size,
                options.flush_interval,
                limits.batch.get(),
                timer_start,
            )
            .await;
            report.send_replace(Some(result));
            result
        });
        let lifecycle = IngestLifecycle {
            shutdown,
            result,
            abort: worker.abort_handle(),
        };
        Ok((
            Self {
                records: Some(records),
                stamp: options.stamp,
                lifecycle: Some(lifecycle),
                bytes,
                dataset,
                transform: None,
            },
            Some(worker),
        ))
    }

    /// Return whether this provider is configured to ingest events.
    pub fn is_enabled(&self) -> bool {
        self.records.is_some()
    }

    /// Dataset receiving events, or `None` when ingestion is disabled.
    pub fn dataset(&self) -> Option<&str> {
        self.dataset.as_deref()
    }

    /// Current queue length and outcomes, including events abandoned at shutdown.
    pub fn stats(&self) -> IngestStats {
        IngestStats {
            queued: self.bytes.queued.load(Ordering::Relaxed),
            sent: self.bytes.sent.load(Ordering::Relaxed),
            dropped: self.bytes.dropped.load(Ordering::Relaxed),
            pending: self.bytes.pending_events.load(Ordering::Relaxed),
        }
    }

    /// Transform the fully stamped event before it can be serialized or queued.
    /// Return `None` to omit it deliberately.
    pub fn with_event_transform(
        mut self,
        transform: impl Fn(Properties) -> Option<Properties> + Send + Sync + 'static,
    ) -> Self {
        self.transform = Some(Box::new(transform));
        self
    }

    /// Submit a raw Axiom record without waiting for delivery.
    /// Ingestion outcomes are reported through `stats` and the worker lifecycle.
    pub fn ingest(&self, fields: Properties) {
        let _ = self.queue_record(fields);
    }

    /// Stop accepting remote events and drain the worker within the requested deadline.
    pub async fn shutdown(&self, deadline: Duration) -> Result<(), AnalyticsError> {
        let Some(lifecycle) = &self.lifecycle else {
            return Ok(());
        };
        lifecycle.shutdown.send_replace(true);
        let mut result = lifecycle.result.clone();
        match tokio::time::timeout(deadline, async {
            let value = result
                .wait_for(Option::is_some)
                .await
                .map_err(|_| HttpError::Unavailable)?;
            value.expect("worker completed")
        })
        .await
        {
            Ok(outcome) => outcome.map_err(AnalyticsError::Transport),
            Err(_) => {
                lifecycle.abort.abort();
                // Wait for the worker process to release its in-flight request and queue.
                while result.changed().await.is_ok() {}
                Err(AnalyticsError::Transport(HttpError::TimedOut))
            }
        }
    }

    fn emit(&self, mut fields: Properties) -> Result<(), AnalyticsError> {
        fields.retain(|_, field| !field.as_str().is_some_and(str::is_empty));
        self.queue_record(fields)
    }

    fn queue_record(&self, fields: Properties) -> Result<(), AnalyticsError> {
        let Some(records) = &self.records else {
            return Ok(());
        };
        if self
            .lifecycle
            .as_ref()
            .is_some_and(|lifecycle| *lifecycle.shutdown.borrow())
        {
            self.bytes.dropped.fetch_add(1, Ordering::Relaxed);
            return Ok(());
        }
        let mut record = self.stamp.clone();
        record.extend(fields);
        record.entry("_time").or_insert_with(|| now().into());
        let enqueue = || {
            let record = match &self.transform {
                Some(transform) => {
                    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        transform(record)
                    })) {
                        Ok(Some(document)) => document,
                        Ok(None) => return Ok(()),
                        Err(_) => return Err(AnalyticsError::Transport(HttpError::InvalidRequest)),
                    }
                }
                None => record,
            };
            let event = serde_json::to_string(&record)
                .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?;
            let bytes = event.len() + 1;
            if bytes > self.bytes.limits.batch.get() {
                return Err(AnalyticsError::Transport(HttpError::InvalidRequest));
            }
            let permit = records
                .try_reserve()
                .map_err(|_| AnalyticsError::Transport(HttpError::Unavailable))?;
            self.bytes.reserve(bytes)?;
            permit.send(Command::Event(QueuedLine {
                queued_bytes: bytes,
                text: event,
                budget: self.bytes.clone(),
                settled: false,
            }));
            Ok(())
        };
        enqueue().inspect_err(|_| {
            self.bytes.dropped.fetch_add(1, Ordering::Relaxed);
        })
    }

    fn event(
        &self,
        kind: &str,
        name: String,
        timestamp: Option<String>,
        fields: Properties,
    ) -> Result<(), AnalyticsError> {
        let timestamp = match timestamp {
            Some(timestamp) => DateTime::parse_from_rfc3339(&timestamp)
                .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?
                .to_utc()
                .to_rfc3339_opts(SecondsFormat::Millis, true),
            None => now(),
        };
        let mut record = Properties::from_iter([
            ("kind".to_owned(), kind.into()),
            ("event".to_owned(), name.into()),
            ("_time".to_owned(), timestamp.into()),
        ]);
        record.extend(fields);
        self.emit(record)
    }
}

async fn run(
    ingest: Ingest,
    mut commands: mpsc::Receiver<Command>,
    mut stopping: watch::Receiver<bool>,
    size: NonZeroUsize,
    interval: Duration,
    max_batch_bytes: usize,
    timer_start: tokio::time::Instant,
) -> Result<(), HttpError> {
    let mut timer = tokio::time::interval_at(timer_start, interval);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut batch = Vec::with_capacity(size.get());
    let mut batch_bytes = 0;
    let mut failure = None;
    loop {
        tokio::select! {
            _ = stopping.changed(), if !commands.is_closed() => commands.close(),
            command = commands.recv() => match command {
                Some(Command::Event(event)) => {
                    if batch_bytes + event.queued_bytes > max_batch_bytes {
                        deliver(&ingest, &mut batch, &mut failure, &stopping).await;
                        batch_bytes = 0;
                    }
                    batch_bytes += event.queued_bytes;
                    batch.push(event);
                    if batch.len() >= size.get() {
                        deliver(&ingest, &mut batch, &mut failure, &stopping).await;
                        batch_bytes = 0;
                    }
                }
                Some(Command::Flush(reply)) => {
                    deliver(&ingest, &mut batch, &mut failure, &stopping).await;
                    batch_bytes = 0;
                    let _ = reply.send(failure.take().map_or(Ok(()), Err));
                }
                None => break,
            },
            _ = timer.tick() => {
                deliver(&ingest, &mut batch, &mut failure, &stopping).await;
                batch_bytes = 0;
            },
        }
    }
    deliver(&ingest, &mut batch, &mut failure, &stopping).await;
    failure.map_or(Ok(()), Err)
}

async fn deliver(
    ingest: &Ingest,
    batch: &mut Vec<QueuedLine>,
    failure: &mut Option<HttpError>,
    stopping: &watch::Receiver<bool>,
) {
    let Some(first) = batch.first() else {
        return;
    };
    let budget = first.budget.clone();
    let mut lines = Vec::with_capacity(batch.len());
    for event in &mut *batch {
        event.start_delivery();
        lines.push(std::mem::take(&mut event.text));
    }
    let retry = !*stopping.borrow();
    match ingest.send(&lines, retry).await {
        Ok(sent) => {
            budget.sent.fetch_add(sent, Ordering::Relaxed);
            let rejected = batch.len() - sent;
            budget.dropped.fetch_add(rejected, Ordering::Relaxed);
            for event in &mut *batch {
                event.settled = true;
            }
            if rejected > 0 {
                *failure = Some(HttpError::InvalidResponse);
            }
        }
        Err(error) => *failure = Some(error),
    }
    batch.clear();
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn fields<const N: usize>(values: [(&str, Option<String>); N]) -> Properties {
    values
        .into_iter()
        .filter_map(|(name, value)| {
            value
                .filter(|value| !value.is_empty())
                .map(|value| (name.to_owned(), Value::String(value)))
        })
        .collect()
}

fn add_properties(record: &mut Properties, attributes: Option<Properties>) {
    if let Some(attributes) = attributes {
        record.insert("properties".to_owned(), Value::Object(attributes));
    }
}

fn normalize_properties<const N: usize>(
    attributes: Option<Properties>,
    matching: [(&str, Option<String>); N],
) -> Properties {
    let mut attributes = attributes.unwrap_or_default();
    for (name, value) in matching {
        attributes.remove(name);
        if let Some(value) = value {
            attributes.insert(name.to_owned(), value.into());
        }
    }
    attributes.retain(|_, value| value.as_str() != Some(""));
    attributes
}

#[async_trait]
impl Analytics for Axiom {
    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        let mut record = fields([("userId", Some(user.user_id))]);
        let properties =
            normalize_properties(user.traits, [("email", user.email), ("name", user.name)]);
        add_properties(&mut record, Some(properties));
        self.event("identify", "user.identified".to_owned(), None, record)
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        let mut record = fields([
            ("userId", event.user_id),
            ("anonymousId", event.anonymous_id),
        ]);
        add_properties(&mut record, event.properties);
        self.event("track", event.name, event.timestamp, record)
    }

    async fn page(&self, page: PageView) -> Result<(), AnalyticsError> {
        let mut record = fields([("userId", page.user_id), ("anonymousId", page.anonymous_id)]);
        let properties = normalize_properties(
            page.properties,
            [
                ("name", page.name),
                ("category", page.category),
                ("url", page.url),
                ("path", page.path),
                ("referrer", page.referrer),
            ],
        );
        add_properties(&mut record, Some(properties));
        self.event("page", "page.view".to_owned(), None, record)
    }

    async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), AnalyticsError> {
        let mut record = fields([("groupId", Some(id.to_owned()))]);
        add_properties(&mut record, traits);
        self.event("group", "group".to_owned(), None, record)
    }

    async fn flush(&self) -> Result<(), AnalyticsError> {
        let Some(records) = &self.records else {
            return Ok(());
        };
        let (reply, result) = oneshot::channel();
        records
            .send(Command::Flush(reply))
            .await
            .map_err(|_| AnalyticsError::Transport(HttpError::Unavailable))?;
        result
            .await
            .map_err(|_| AnalyticsError::Transport(HttpError::Unavailable))?
            .map_err(AnalyticsError::Transport)
    }
}

/// Represent log fields in a single JSON string by default, or as a nested object.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum LogFieldsMode {
    #[default]
    Json,
    Object,
}

/// A structured log argument. Errors carry an application-approved message and fields.
pub enum LogArgument<'a> {
    Value(&'a Value),
    Error {
        message: &'a str,
        fields: &'a Properties,
    },
}

/// Split words, structured fields, errors, and extra values into one log entry.
pub fn split_log_args<'a>(
    arguments: impl IntoIterator<Item = LogArgument<'a>>,
) -> (String, Properties) {
    let mut words = Vec::new();
    let mut fields = Properties::new();
    let mut errors = Vec::new();
    let mut extra = Vec::new();
    for argument in arguments {
        match argument {
            LogArgument::Value(Value::String(value)) => words.push(value.clone()),
            LogArgument::Value(Value::Number(value)) => {
                words.push(value.as_f64().map_or_else(
                    || value.to_string(),
                    |number| ryu_js::Buffer::new().format(number).to_owned(),
                ));
            }
            LogArgument::Value(Value::Bool(value)) => words.push(value.to_string()),
            LogArgument::Value(Value::Object(values)) => fields.extend(values.clone()),
            LogArgument::Value(value) => extra.push(value.clone()),
            LogArgument::Error { message, fields } => {
                let mut error = fields.clone();
                error.insert("message".to_owned(), message.into());
                errors.push(Value::Object(error));
            }
        }
    }
    match errors.len() {
        0 => {}
        1 => {
            let error = errors.pop().expect("one log error");
            if words.is_empty()
                && let Some(message) = error["message"].as_str()
            {
                words.push(message.to_owned());
            }
            fields.insert("error".to_owned(), error);
        }
        _ => {
            fields.insert("errors".to_owned(), Value::Array(errors));
        }
    }
    if !extra.is_empty() {
        fields.insert("args".to_owned(), Value::Array(extra));
    }
    (words.join(" "), fields)
}

pub struct LoggerOptions {
    pub inner: Option<Arc<dyn Logger>>,
    pub level: Level,
    pub fields_mode: LogFieldsMode,
}

impl Default for LoggerOptions {
    fn default() -> Self {
        Self {
            inner: Some(Arc::new(Console)),
            level: Level::Info,
            fields_mode: LogFieldsMode::Json,
        }
    }
}

/// Forward local logs and mirror selected records to Axiom.
pub struct AxiomLogger {
    provider: Arc<Axiom>,
    options: LoggerOptions,
}

impl AxiomLogger {
    pub fn new(provider: Arc<Axiom>, options: LoggerOptions) -> Self {
        Self { provider, options }
    }

    pub fn is_enabled(&self) -> bool {
        self.provider.is_enabled()
    }

    pub fn emit_args<'a>(
        &self,
        level: Level,
        arguments: impl IntoIterator<Item = LogArgument<'a>>,
    ) {
        let (message, fields) = split_log_args(arguments);
        self.emit(Entry {
            level,
            message: &message,
            fields: &fields,
        });
    }

    pub async fn flush(&self) -> Result<(), AnalyticsError> {
        self.provider.flush().await
    }

    /// Drain the remote worker without stopping the inner logger.
    pub async fn shutdown(&self, deadline: Duration) -> Result<(), AnalyticsError> {
        self.provider.shutdown(deadline).await
    }
}

impl Logger for AxiomLogger {
    fn emit(&self, entry: Entry<'_>) {
        if entry.level == Level::Silent {
            return;
        }
        if let Some(inner) = &self.options.inner {
            inner.emit(entry);
        }
        if entry.level < self.options.level || !self.is_enabled() {
            return;
        }
        let mut record = Properties::from_iter([
            ("kind".to_owned(), "log".into()),
            ("_time".to_owned(), now().into()),
            (
                "level".to_owned(),
                serde_json::to_value(entry.level).unwrap_or(Value::Null),
            ),
            ("message".to_owned(), entry.message.into()),
        ]);
        if !entry.fields.is_empty() {
            let fields = match self.options.fields_mode {
                LogFieldsMode::Json => Value::String(
                    serde_json::to_string(entry.fields).unwrap_or_else(|_| "{}".to_owned()),
                ),
                LogFieldsMode::Object => Value::Object(entry.fields.clone()),
            };
            record.insert("fields".to_owned(), fields);
        }
        self.provider.ingest(record);
    }
}
