use std::{
    sync::{PoisonError, RwLock},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{HeaderMap, Method, StatusCode, header};
use molecule_api::config::ConfigProvider;
use molecule_api::data_store::query_integer;
use molecule_api::error_tracking::{
    Context, ErrorTrackingProvider, Severity, TrackingError, User, sanitized_data,
};
use molecule_api::http::HttpError;
use molecule_api::logger::{Entry, Level, Logger};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, send};
use serde_json::{Map, Value, json};
use tokio::{
    runtime::Handle,
    sync::{mpsc, oneshot},
    time::Instant,
};
use url::Url;
use uuid::Uuid;

const EVENT_QUEUE_CAPACITY: usize = 64;
const MAX_EVENT_BYTES: usize = 192 * 1024;
const CONTENT_TYPE: &str = "application/x-sentry-envelope";
const FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
const DEFAULT_RETRY_AFTER: Duration = Duration::from_secs(60);

pub struct SentryConfig {
    pub environment: Option<String>,
    pub traces_sample_rate: Option<f64>,
    pub timeout: Duration,
}

impl Default for SentryConfig {
    fn default() -> Self {
        Self {
            environment: None,
            traces_sample_rate: None,
            timeout: Duration::from_secs(8),
        }
    }
}

pub fn parse_traces_sample_rate(raw: Option<&str>, logger: Option<&dyn Logger>) -> Option<f64> {
    let raw = raw.filter(|value| !value.is_empty())?;
    let parsed = raw.trim().parse::<f64>().ok();
    match parsed {
        Some(rate) if rate.is_finite() && (0.0..=1.0).contains(&rate) => Some(rate),
        _ => {
            if let Some(logger) = logger {
                let fields = Map::from_iter([
                    (
                        "key".to_owned(),
                        Value::String("SENTRY_TRACES_SAMPLE_RATE".to_owned()),
                    ),
                    ("value".to_owned(), Value::String(raw.to_owned())),
                ]);
                logger.emit(Entry {
                    level: Level::Warn,
                    message: "error-tracking: SENTRY_TRACES_SAMPLE_RATE must be a number between 0 and 1; tracing disabled.",
                    fields: &fields,
                });
            }
            None
        }
    }
}

#[derive(Default)]
pub struct Sentry {
    queue: Option<mpsc::Sender<Work>>,
    environment: String,
    traces_sample_rate: Option<f64>,
    user: RwLock<Option<User>>,
}

enum Work {
    Event(Vec<u8>),
    Flush(oneshot::Sender<bool>),
}

impl Sentry {
    pub fn new(dsn: Option<&SecretValue>, config: SentryConfig) -> Result<Self, HttpError> {
        let Some(dsn) = dsn.filter(|value| !value.expose().trim().is_empty()) else {
            return Ok(Self::default());
        };
        let (client, project) = transport(dsn, config.timeout)?;
        let handle = Handle::try_current().map_err(|_| HttpError::InvalidConfiguration)?;
        let (queue, work) = mpsc::channel(EVENT_QUEUE_CAPACITY);
        handle.spawn(deliver(client, project, work));
        let traces_sample_rate = config
            .traces_sample_rate
            .filter(|rate| rate.is_finite() && (0.0..=1.0).contains(rate));
        Ok(Self {
            queue: Some(queue),
            environment: config
                .environment
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "production".to_owned()),
            traces_sample_rate,
            user: RwLock::new(None),
        })
    }

    pub fn from_environment() -> Result<Self, HttpError> {
        Self::from_settings(|key| std::env::var(key).ok().map(SecretValue::new), None)
    }

    /// Resolve Sentry settings from an application's configuration bond.
    pub fn from_configuration(config: &dyn ConfigProvider) -> Result<Self, HttpError> {
        Self::from_settings(|key| config.get(key), None)
    }

    /// Resolve Sentry settings from an application's configuration bond and log
    /// warnings (such as an invalid `SENTRY_TRACES_SAMPLE_RATE`) through `logger`.
    pub fn from_configuration_with_logger(
        config: &dyn ConfigProvider,
        logger: &dyn Logger,
    ) -> Result<Self, HttpError> {
        Self::from_settings(|key| config.get(key), Some(logger))
    }

    pub fn is_enabled(&self) -> bool {
        self.queue.is_some()
    }

    pub fn environment(&self) -> &str {
        &self.environment
    }

    pub fn traces_sample_rate(&self) -> Option<f64> {
        self.traces_sample_rate
    }

    fn from_settings(
        setting: impl Fn(&str) -> Option<SecretValue>,
        logger: Option<&dyn Logger>,
    ) -> Result<Self, HttpError> {
        let secret = setting("SENTRY_DSN");
        let environment = setting("SENTRY_ENVIRONMENT")
            .filter(|value| !value.expose().is_empty())
            .or_else(|| setting("NODE_ENV").filter(|value| !value.expose().is_empty()))
            .map(|value| value.expose().to_owned());
        let raw_rate = setting("SENTRY_TRACES_SAMPLE_RATE");
        let traces_sample_rate = if secret
            .as_ref()
            .is_some_and(|dsn| !dsn.expose().trim().is_empty())
        {
            parse_traces_sample_rate(raw_rate.as_ref().map(SecretValue::expose), logger)
        } else {
            None
        };
        Self::new(
            secret.as_ref(),
            SentryConfig {
                environment,
                traces_sample_rate,
                ..SentryConfig::default()
            },
        )
    }

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register_many([
            Definition {
                help_url: Some("https://sentry.io/settings/projects/".to_owned()),
                example: Some("https://examplePublicKey@o0.ingest.sentry.io/0".to_owned()),
                ..Definition::required(
                    "SENTRY_DSN",
                    "Sentry DSN — Sentry → Settings → Projects → your project → Client Keys (DSN); copy the DSN. Until it is set the bond is a no-op (no events are sent).",
                )
            },
            Definition {
                required: false,
                example: Some("production".to_owned()),
                ..Definition::required(
                    "SENTRY_ENVIRONMENT",
                    "Sentry environment — Environment tag applied to every event (e.g. production, staging); defaults to NODE_ENV when unset.",
                )
            },
            Definition {
                required: false,
                example: Some("0.1".to_owned()),
                ..Definition::required(
                    "SENTRY_TRACES_SAMPLE_RATE",
                    "Sentry traces sample rate — Fraction between 0 and 1 of transactions sampled for performance tracing (e.g. 0.1 = 10%); unset disables tracing.",
                )
            },
        ]);
    }

    fn capture(
        &self,
        mut event: Map<String, Value>,
        level: Severity,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        let Some(queue) = &self.queue else {
            return Ok(None);
        };
        let id = Uuid::new_v4().simple().to_string();
        let now = Utc::now();
        let timestamp = now.to_rfc3339_opts(SecondsFormat::Millis, true);
        event.insert("event_id".to_owned(), json!(id));
        event.insert(
            "timestamp".to_owned(),
            json!(now.timestamp_millis() as f64 / 1000.0),
        );
        event.insert("platform".to_owned(), json!("rust"));
        event.insert("level".to_owned(), json!(level));
        event.insert("environment".to_owned(), json!(self.environment));
        let context = context.map_or_else(Context::default, Context::sanitized);
        if let Some(tags) = context.tags {
            event.insert("tags".to_owned(), json!(tags));
        }
        let user = context.user.or_else(|| {
            self.user
                .read()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
        });
        if let Some(user) = user {
            let fields = [
                ("id", user.id),
                ("email", user.email),
                ("username", user.username),
                ("ip_address", user.ip_address),
            ];
            let user = fields
                .into_iter()
                .filter_map(|(name, value)| {
                    value.map(|value| (name.to_owned(), Value::String(value)))
                })
                .collect::<Map<_, _>>();
            event.insert("user".to_owned(), Value::Object(user));
        }
        if context.extra.is_some() || context.request.is_some() {
            let mut extra = context.extra.unwrap_or_default();
            if let Some(request) = context.request {
                extra.insert("request".to_owned(), json!(request));
            }
            event.insert("extra".to_owned(), Value::Object(extra));
        }
        let body = serde_json::to_vec(&event).map_err(|_| TrackingError::Unavailable)?;
        if body.len() > MAX_EVENT_BYTES {
            return Err(TrackingError::BufferFull);
        }
        let mut payload = Vec::with_capacity(body.len() + 160);
        serde_json::to_writer(&mut payload, &json!({"event_id":id,"sent_at":timestamp}))
            .map_err(|_| TrackingError::Unavailable)?;
        payload.push(b'\n');
        serde_json::to_writer(&mut payload, &json!({"type":"event","length":body.len()}))
            .map_err(|_| TrackingError::Unavailable)?;
        payload.push(b'\n');
        payload.extend(body);
        queue
            .try_send(Work::Event(payload))
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => TrackingError::BufferFull,
                mpsc::error::TrySendError::Closed(_) => TrackingError::Unavailable,
            })?;
        Ok(Some(id))
    }
}

#[async_trait]
impl ErrorTrackingProvider for Sentry {
    fn capture_exception(
        &self,
        error: &Value,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        if self.queue.is_none() {
            return Ok(None);
        }
        let error = sanitized_data(error);
        let value = error
            .as_str()
            .or_else(|| error.get("message").and_then(Value::as_str))
            .map_or_else(|| error.to_string(), str::to_owned);
        let name = error.get("name").and_then(Value::as_str).unwrap_or("Error");
        let mut event = Map::new();
        event.insert(
            "exception".to_owned(),
            json!({"values":[{"type":name,"value":value}]}),
        );
        self.capture(event, Severity::Error, context)
    }

    fn capture_message(
        &self,
        message: &str,
        level: Severity,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        let mut event = Map::new();
        event.insert("message".to_owned(), Value::String(message.to_owned()));
        self.capture(event, level, context)
    }

    fn set_user(&self, user: Option<User>) -> Result<(), TrackingError> {
        if self.queue.is_some() {
            *self.user.write().unwrap_or_else(PoisonError::into_inner) = user;
        }
        Ok(())
    }

    async fn flush(&self, timeout: Option<Duration>) -> Result<bool, TrackingError> {
        let Some(queue) = &self.queue else {
            return Ok(true);
        };
        let (signal, accepted) = oneshot::channel();
        let result = tokio::time::timeout(timeout.unwrap_or(FLUSH_TIMEOUT), async {
            queue
                .send(Work::Flush(signal))
                .await
                .map_err(|_| TrackingError::Unavailable)?;
            accepted.await.map_err(|_| TrackingError::Unavailable)
        })
        .await;
        result.unwrap_or(Ok(false))
    }
}

fn transport(dsn: &SecretValue, timeout: Duration) -> Result<(ServiceClient, String), HttpError> {
    let mut endpoint =
        Url::parse(dsn.expose().trim()).map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_endpoint(&endpoint)
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
        || !valid_key(endpoint.username())
        || endpoint.password().is_some_and(|key| !valid_key(key))
    {
        return Err(HttpError::InvalidConfiguration);
    }
    let project = endpoint
        .path()
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|id| !id.is_empty() && id.bytes().all(|digit| digit.is_ascii_digit()))
        .ok_or(HttpError::InvalidConfiguration)?
        .to_owned();
    let mut credential = format!(
        "Sentry sentry_version=7, sentry_key={}, sentry_client=molecule-rust/0.1.0",
        endpoint.username()
    );
    if let Some(secret) = endpoint.password() {
        credential.push_str(", sentry_secret=");
        credential.push_str(secret);
    }
    endpoint
        .set_username("")
        .map_err(|_| HttpError::InvalidConfiguration)?;
    endpoint
        .set_password(None)
        .map_err(|_| HttpError::InvalidConfiguration)?;
    endpoint
        .path_segments_mut()
        .map_err(|_| HttpError::InvalidConfiguration)?
        .pop_if_empty()
        .pop();
    let client = ServiceClient::new(
        endpoint.as_str(),
        Some((header::HeaderName::from_static("x-sentry-auth"), credential)),
        timeout,
    )?;
    Ok((client, project))
}

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

async fn deliver(client: ServiceClient, project: String, mut work: mpsc::Receiver<Work>) {
    let mut delivered = true;
    let mut limits = RateLimits::default();
    while let Some(item) = work.recv().await {
        match item {
            Work::Event(payload) => {
                if limits
                    .errors
                    .or(limits.all)
                    .is_some_and(|until| until > Instant::now())
                {
                    delivered = false;
                    continue;
                }
                let request =
                    client.request_directory(Method::POST, &["api", &project, "envelope"]);
                if let Ok(request) = request {
                    let response = send(
                        request
                            .header(header::CONTENT_TYPE, CONTENT_TYPE)
                            .body(payload),
                    )
                    .await;
                    if let Ok(response) = &response {
                        limits.observe(response.status(), response.headers());
                    }
                    delivered &= response.and_then(accepted).is_ok();
                } else {
                    delivered = false;
                }
            }
            Work::Flush(signal) => {
                if signal.send(delivered).is_ok() {
                    delivered = true;
                }
            }
        }
    }
}

#[derive(Default)]
struct RateLimits {
    all: Option<Instant>,
    errors: Option<Instant>,
}

impl RateLimits {
    fn observe(&mut self, status: StatusCode, headers: &HeaderMap) {
        let now = Instant::now();
        let until = |delay| now.checked_add(delay).unwrap_or(now + DEFAULT_RETRY_AFTER);
        let header = |name| {
            headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .filter(|value| !value.is_empty())
        };
        if let Some(limits) = header("x-sentry-rate-limits") {
            for limit in limits.trim().split(',') {
                let mut parts = limit.split(':');
                let delay = retry_seconds(parts.next()).unwrap_or(DEFAULT_RETRY_AFTER);
                let categories = parts.next().unwrap_or_default();
                if categories.is_empty() {
                    self.all = Some(until(delay));
                } else if categories.split(';').any(|category| category == "error") {
                    self.errors = Some(until(delay));
                }
            }
        } else if let Some(value) = header("retry-after") {
            let delay = retry_seconds(Some(value))
                .or_else(|| {
                    let date = DateTime::parse_from_rfc2822(value).ok()?;
                    Some((date.to_utc() - Utc::now()).to_std().unwrap_or_default())
                })
                .unwrap_or(DEFAULT_RETRY_AFTER);
            self.all = Some(until(delay));
        } else if status == StatusCode::TOO_MANY_REQUESTS {
            self.all = Some(until(DEFAULT_RETRY_AFTER));
        }
    }
}

fn retry_seconds(value: Option<&str>) -> Option<Duration> {
    query_integer(value).map(|seconds| Duration::from_secs(seconds.max(0) as u64))
}
