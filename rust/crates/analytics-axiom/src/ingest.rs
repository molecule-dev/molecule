use std::time::Duration;

use http::{HeaderValue, Method, header};
use molecule_api::http::HttpError;
use molecule_api_http::{ServiceClient, json, send};
use serde::Deserialize;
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

    pub(super) async fn send(&self, batch: &[String]) -> Result<(), HttpError> {
        let data = batch.join("\n");
        let mut attempt = 0;
        loop {
            let retry = self.post(batch.len(), data.clone()).await;
            match retry {
                Err((error, backoff)) if attempt < 2 && retryable(error) => {
                    let delay = backoff.unwrap_or(Duration::from_millis(250 << attempt));
                    tokio::time::sleep(delay).await;
                    attempt += 1;
                }
                result => return result.map_err(|(error, _)| error),
            }
        }
    }

    async fn post(&self, count: usize, data: String) -> Result<(), (HttpError, Option<Duration>)> {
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
            let delay = response
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok())
                .map(|seconds| Duration::from_secs(seconds.clamp(1, 60)));
            return Err((HttpError::Rejected(response.status().as_u16()), delay));
        }
        let result: IngestAnswer = json(response).await.map_err(|error| (error, None))?;
        if result.failed == 0 && result.ingested == count {
            Ok(())
        } else {
            Err((HttpError::InvalidResponse, None))
        }
    }
}

#[derive(Deserialize)]
struct IngestAnswer {
    ingested: usize,
    failed: usize,
}

fn retryable(error: HttpError) -> bool {
    matches!(
        error,
        HttpError::Rejected(429 | 500..=599) | HttpError::Unavailable | HttpError::TimedOut
    )
}
