//! Shared streaming, deadline, and retry behavior for HTTP chat providers.

use std::future::Future;
use std::net::IpAddr;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::{StreamExt, stream};
use http::HeaderValue;
use molecule_api::ai::{Chat, ChatError, ChatStream, Event};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Generic provider failure text for presentation to a client.
pub const GENERAL_ERROR: &str = "AI service error. Please try again.";
pub const RATE_LIMITED: &str = "AI rate limit exceeded. Please try again shortly.";
pub const OVERLOADED: &str = "AI service is temporarily overloaded. Please try again in a moment.";

/// Backpressured sender for one chat invocation.
pub type Sender = mpsc::Sender<Result<Event, ChatError>>;

/// Drive HTTP work only while the caller polls the stream. Dropping the stream releases the
/// request and its response body, including before headers arrive and during provider backoff.
pub fn chat_stream<'a, F>(
    params: Chat,
    timeout: Duration,
    run: impl FnOnce(Chat, Sender) -> F + Send + 'a,
) -> ChatStream<'a>
where
    F: Future<Output = Result<(), ChatError>> + Send + 'a,
{
    let cancel = params.cancellation.clone();
    let (tx, rx) = mpsc::channel(16);
    let drive = async move {
        let result = tokio::select! {
            biased;
            _ = tx.closed() => return,
            _ = cancel.cancelled() => Err(ChatError::Cancelled),
            result = tokio::time::timeout(timeout, run(params, tx.clone())) => {
                match result { Ok(result) => result, Err(_) => emit(&tx, api_error(GENERAL_ERROR)).await }
            }
        };
        if let Err(error) = result {
            let _accepted = tx.send(Err(error)).await;
        }
    };
    let events = stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|event| (event, rx))
    });
    let driver = stream::once(drive).filter_map(|()| async { None });
    Box::pin(stream::select(events, driver))
}

/// Emit one redacted client-facing API error.
pub fn api_error(message: &str) -> Event {
    Event::Error {
        message: message.to_owned(),
        error_key: Some("ai.error.apiError".to_owned()),
    }
}

pub async fn emit(tx: &Sender, event: Event) -> Result<(), ChatError> {
    tx.send(Ok(event)).await.map_err(|_| ChatError::Cancelled)
}

pub async fn forward(tx: &Sender, events: Vec<Event>) -> Result<(), ChatError> {
    for event in events {
        emit(tx, event).await?;
    }
    Ok(())
}

/// Compute bounded exponential backoff and honor numeric and HTTP-date Retry-After headers.
pub fn retry_after(value: Option<&HeaderValue>, attempt: u64) -> Duration {
    retry_delay(retry_after_seconds(value), attempt)
}

/// Parse a Retry-After delta or date for a request's retry diagnostics.
pub fn retry_after_seconds(value: Option<&HeaderValue>) -> Option<u64> {
    value
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value.parse::<u64>().ok().or_else(|| {
                DateTime::parse_from_rfc2822(value).ok().map(|date| {
                    u64::try_from((date.to_utc() - Utc::now()).num_seconds()).unwrap_or(0)
                })
            })
        })
}

pub fn retry_delay(requested: Option<u64>, attempt: u64) -> Duration {
    let base = requested.map_or_else(|| 1 << attempt.min(5), |value| value.min(60));
    let jitter = u64::from(Uuid::new_v4().as_bytes()[0]);
    Duration::from_millis(base * 1_000 + jitter)
}

/// Protect bearer tokens from cleartext transport outside trusted loopback endpoints.
pub fn secure_endpoint(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        || url.scheme() == "http"
            && url.host_str().is_some_and(|host| {
                host == "localhost"
                    || host
                        .trim_matches(['[', ']'])
                        .parse::<IpAddr>()
                        .is_ok_and(|address| address.is_loopback())
            })
}
