use std::time::Duration;

use chrono::{DateTime, Utc};
use http::{HeaderValue, Method, header};
use molecule_api::http::HttpError;
use molecule_api_http::{ServiceClient, body, send};
use serde_json::Value;
use url::Url;

use crate::Options;

pub(super) struct Ingest {
    client: ServiceClient,
    dataset: String,
    organization: Option<HeaderValue>,
    edge: bool,
}

impl Ingest {
    pub(super) fn new(options: &Options) -> Result<Self, HttpError> {
        let edge = options
            .edge_endpoint
            .as_deref()
            .map(str::trim)
            .filter(|endpoint| !endpoint.is_empty());
        let endpoint = Url::parse(edge.unwrap_or(&options.api_endpoint))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let local = matches!(
            endpoint.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        );
        if !(endpoint.scheme() == "https" || local && endpoint.scheme() == "http") {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((
                header::AUTHORIZATION,
                format!("Bearer {}", options.token.trim()),
            )),
            options.timeout,
        )?;
        let organization = options
            .organization
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(|id| {
                let mut value =
                    HeaderValue::from_str(id).map_err(|_| HttpError::InvalidConfiguration)?;
                value.set_sensitive(true);
                Ok::<_, HttpError>(value)
            })
            .transpose()?;
        Ok(Self {
            client,
            dataset: options.dataset.trim().to_owned(),
            organization,
            edge: edge.is_some(),
        })
    }

    pub(super) async fn send(&self, batch: &[String], retry: bool) -> Result<usize, HttpError> {
        let data = batch.join("\n");
        let mut attempt = 0;
        let retries = if retry { 4 } else { 0 };
        loop {
            match self.post(batch.len(), data.clone()).await {
                Err((error, backoff)) if attempt < retries && retryable(error) => {
                    let delay = backoff
                        .map(|delay| delay.max(Duration::from_millis(500)))
                        .unwrap_or_else(|| Duration::from_millis(500 << attempt));
                    tokio::time::sleep(delay).await;
                    attempt += 1;
                }
                result => return result.map_err(|(error, _)| error),
            }
        }
    }

    async fn post(
        &self,
        count: usize,
        data: String,
    ) -> Result<usize, (HttpError, Option<Duration>)> {
        let path: &[&str] = if self.edge {
            &["v1", "ingest", &self.dataset]
        } else {
            &["v1", "datasets", &self.dataset, "ingest"]
        };
        let mut request = self
            .client
            .request(Method::POST, path)
            .map_err(|error| (error, None))?
            .header(header::CONTENT_TYPE, "application/x-ndjson")
            .body(data);
        if let Some(organization) = self.organization.as_ref() {
            request = request.header("x-axiom-org-id", organization.clone());
        }
        let response = send(request).await.map_err(|error| (error, None))?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let delay = if matches!(status, 429 | 503) {
                response
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(retry_after)
            } else {
                None
            };
            return Err((HttpError::Rejected(status), delay));
        }
        let answer = body(response)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let failed = answer
            .as_ref()
            .and_then(|answer| match &answer["failed"] {
                Value::Number(value) => value.as_f64(),
                Value::String(value) => value.trim().parse().ok(),
                Value::Bool(true) => Some(1.0),
                _ => None,
            })
            .filter(|count| count.is_finite() && *count > 0.0)
            .map_or(0, |failed| (failed as usize).min(count));
        Ok(count - failed)
    }
}

fn retry_after(header: &str) -> Option<Duration> {
    let header = header.trim();
    let delay = match header.parse::<f64>() {
        Ok(seconds) if seconds.is_finite() && seconds >= 0.0 => {
            Duration::from_secs_f64(seconds.min(60.0))
        }
        _ => DateTime::parse_from_rfc2822(header)
            .ok()?
            .signed_duration_since(Utc::now())
            .to_std()
            .unwrap_or_default(),
    };
    Some(delay.min(Duration::from_secs(60)))
}

fn retryable(error: HttpError) -> bool {
    matches!(
        error,
        HttpError::Rejected(429 | 500..=599) | HttpError::Unavailable | HttpError::TimedOut
    )
}
