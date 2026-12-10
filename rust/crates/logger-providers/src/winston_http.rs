use std::{io, time::Duration};

use http::{Method, StatusCode, header};
use molecule_api::{http::HttpError, logger::Level, secrets::SecretValue};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, send};
use serde_json::{Map, Value};
use tokio::{
    runtime::Handle,
    sync::{mpsc, oneshot},
    time::timeout,
};
use url::Url;

use crate::Destination;

const MAX_PENDING: usize = 64;
const MAX_RECORD_BYTES: usize = 64 * 1024;

/// Connection settings for a JSON Winston HTTP destination.
pub struct WinstonHttpOptions {
    /// Optional value for the request's Authorization header.
    pub authorization: Option<SecretValue>,
    pub timeout: Duration,
}

impl Default for WinstonHttpOptions {
    fn default() -> Self {
        Self {
            authorization: None,
            timeout: Duration::from_secs(8),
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
        let authorization = options
            .authorization
            .map(|value| (header::AUTHORIZATION, value.expose().to_owned()));
        let client = ServiceClient::new(endpoint.as_str(), authorization, options.timeout)?;
        let runtime = Handle::try_current().map_err(|_| HttpError::InvalidConfiguration)?;
        let (pending, work) = mpsc::channel(MAX_PENDING);
        runtime.spawn(deliver(client, work));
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

async fn deliver(client: ServiceClient, mut work: mpsc::Receiver<Delivery>) {
    let mut delivered = true;
    while let Some(item) = work.recv().await {
        match item {
            Delivery::Record(record) => {
                let response = send(
                    client
                        .request_endpoint(Method::POST)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(record),
                )
                .await;
                delivered &= response.is_ok_and(|response| response.status() == StatusCode::OK);
            }
            Delivery::Flush(signal) => {
                if signal.send(delivered).is_ok() {
                    delivered = true;
                }
            }
        }
    }
}
