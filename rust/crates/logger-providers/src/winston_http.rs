use std::{io, num::NonZeroUsize, time::Duration};

use http::{HeaderName, HeaderValue, Method, StatusCode, header};
use molecule_api::{http::HttpError, logger::Level, secrets::SecretValue};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, send};
use serde_json::{Map, Value};
use tokio::{
    runtime::Handle,
    sync::{mpsc, oneshot},
    time::{Instant, timeout, timeout_at},
};
use url::Url;

use crate::Destination;

const MAX_PENDING: usize = 64;
const MAX_RECORD_BYTES: usize = 64 * 1024;

/// Connection settings for a JSON Winston HTTP destination.
pub struct WinstonHttpOptions {
    /// Optional value for the request's Authorization header.
    pub authorization: Option<SecretValue>,
    /// Additional HTTP headers sent on each log POST request.
    pub headers: Vec<(String, SecretValue)>,
    pub timeout: Duration,
    pub batch: Option<WinstonHttpBatch>,
}

/// Send a JSON array when the interval expires or the batch reaches capacity.
#[derive(Clone, Copy, Debug)]
pub struct WinstonHttpBatch {
    pub max_records: NonZeroUsize,
    pub interval: Duration,
}

impl Default for WinstonHttpBatch {
    fn default() -> Self {
        Self {
            max_records: NonZeroUsize::new(10).expect("default batch fits the queue"),
            interval: Duration::from_secs(5),
        }
    }
}

impl Default for WinstonHttpOptions {
    fn default() -> Self {
        Self {
            authorization: None,
            headers: Vec::new(),
            timeout: Duration::from_secs(8),
            batch: None,
        }
    }
}

/// Deliver JSON logs by POST without blocking the application logger.
pub struct WinstonHttp {
    pending: mpsc::Sender<Delivery>,
}

enum Delivery {
    Record(String),
    Flush(oneshot::Sender<bool>),
}

impl WinstonHttp {
    /// Create a destination pinned to its configured URL on the current Tokio runtime.
    pub fn new(endpoint: &str, options: WinstonHttpOptions) -> Result<Self, HttpError> {
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration);
        }
        if options.batch.is_some_and(|batch| {
            batch.max_records.get() > MAX_PENDING
                || batch.interval.is_zero()
                || Instant::now().checked_add(batch.interval).is_none()
        }) {
            return Err(HttpError::InvalidConfiguration);
        }
        let mut extra_headers = Vec::with_capacity(options.headers.len());
        for (name, value) in options.headers {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| HttpError::InvalidConfiguration)?;
            let mut val = HeaderValue::from_str(value.expose())
                .map_err(|_| HttpError::InvalidConfiguration)?;
            val.set_sensitive(true);
            extra_headers.push((name, val));
        }
        let authorization = options
            .authorization
            .map(|value| (header::AUTHORIZATION, value.expose().to_owned()));
        let client = ServiceClient::new(endpoint.as_str(), authorization, options.timeout)?;
        let runtime = Handle::try_current().map_err(|_| HttpError::InvalidConfiguration)?;
        let (pending, work) = mpsc::channel(MAX_PENDING);
        runtime.spawn(deliver(client, extra_headers, work, options.batch));
        Ok(Self { pending })
    }

    /// Wait for queued records and report whether the receiver accepted each POST.
    pub async fn flush(&self, deadline: Duration) -> Result<bool, HttpError> {
        let (send, receive) = oneshot::channel();
        timeout(deadline, async {
            self.pending
                .send(Delivery::Flush(send))
                .await
                .map_err(|_| HttpError::Unavailable)?;
            receive.await.map_err(|_| HttpError::Unavailable)
        })
        .await
        .unwrap_or(Ok(false))
    }
}

impl Destination for WinstonHttp {
    fn write_line(&self, _level: Level, record: &str) -> io::Result<()> {
        if record.len() > MAX_RECORD_BYTES
            || serde_json::from_str::<Map<String, Value>>(record).is_err()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "expected a bounded JSON log record",
            ));
        }
        self.pending
            .try_send(Delivery::Record(record.to_owned()))
            .map_err(|error| {
                let kind = match error {
                    mpsc::error::TrySendError::Full(_) => io::ErrorKind::WouldBlock,
                    mpsc::error::TrySendError::Closed(_) => io::ErrorKind::BrokenPipe,
                };
                io::Error::new(kind, "log delivery queue unavailable")
            })
    }
}

async fn deliver(
    client: ServiceClient,
    extra_headers: Vec<(HeaderName, HeaderValue)>,
    mut work: mpsc::Receiver<Delivery>,
    batch: Option<WinstonHttpBatch>,
) {
    let mut delivered = true;
    let mut pending = Vec::new();
    let mut deadline = None;
    loop {
        let next = if let Some(at) = deadline {
            if Instant::now() >= at {
                delivered &= post_batch(&client, &extra_headers, &mut pending).await;
                deadline = None;
                continue;
            }
            timeout_at(at, work.recv()).await
        } else {
            Ok(work.recv().await)
        };
        let item = match next {
            Ok(Some(item)) => item,
            Ok(None) => {
                post_batch(&client, &extra_headers, &mut pending).await;
                break;
            }
            Err(_) => {
                delivered &= post_batch(&client, &extra_headers, &mut pending).await;
                deadline = None;
                continue;
            }
        };
        match item {
            Delivery::Record(record) => {
                let Some(batch) = batch else {
                    delivered &= post_record(&client, &extra_headers, record).await;
                    continue;
                };
                if pending.is_empty() {
                    deadline = Instant::now().checked_add(batch.interval);
                }
                pending.push(record);
                if pending.len() == batch.max_records.get() || deadline.is_none() {
                    delivered &= post_batch(&client, &extra_headers, &mut pending).await;
                    deadline = None;
                }
            }
            Delivery::Flush(signal) => {
                delivered &= post_batch(&client, &extra_headers, &mut pending).await;
                deadline = None;
                if signal.send(delivered).is_ok() {
                    delivered = true;
                }
            }
        }
    }
}

async fn post_batch(
    client: &ServiceClient,
    extra_headers: &[(HeaderName, HeaderValue)],
    pending: &mut Vec<String>,
) -> bool {
    if pending.is_empty() {
        return true;
    }
    let body = format!("[{}]", pending.join(","));
    pending.clear();
    post_record(client, extra_headers, body).await
}

async fn post_record(
    client: &ServiceClient,
    extra_headers: &[(HeaderName, HeaderValue)],
    body: String,
) -> bool {
    let mut request = client
        .request_endpoint(Method::POST)
        .header(header::CONTENT_TYPE, "application/json");
    for (name, value) in extra_headers {
        request = request.header(name, value);
    }
    send(request.body(body))
        .await
        .is_ok_and(|response| response.status() == StatusCode::OK)
}
