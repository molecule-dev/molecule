//! OpenAI, Gemini, and hosted Molecule embedding providers.

mod gemini;
pub mod local;
mod molecule;
mod openai;

use std::num::NonZeroUsize;
use std::time::Duration;

use http::{HeaderName, Method, header};
use molecule_api::embeddings::Batch;
use molecule_api::http::HttpError;
use molecule_api::vector::Embedding;
use molecule_api_http::ai_transport::retry_after_seconds;
use molecule_api_http::{Incoming, ServiceClient, accepted, json, json_with_limit, send};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use url::Url;

pub use gemini::{Gemini, GeminiCode, GeminiError, GeminiOptions, prefix};
pub use molecule::{Molecule, MoleculeError, MoleculeOptions};
pub use openai::{OpenAi, OpenAiOptions};

type Result<T> = std::result::Result<T, HttpError>;

fn client(
    endpoint: &str,
    credential: Option<(HeaderName, String)>,
    timeout: Duration,
) -> Result<ServiceClient> {
    let url = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || local && url.scheme() == "http") {
        return Err(HttpError::InvalidConfiguration);
    }
    ServiceClient::new(url.as_str(), credential, timeout)
}

async fn post<T: DeserializeOwned>(
    client: &ServiceClient,
    path: &[&str],
    body: &impl Serialize,
    retryable: &[u16],
    maximum_bytes: Option<usize>,
) -> Result<T> {
    let response = accepted(post_response(client, path, body, retryable).await?)?;
    match maximum_bytes {
        Some(limit) => json_with_limit(response, limit).await,
        None => json(response).await,
    }
}

async fn post_response(
    client: &ServiceClient,
    path: &[&str],
    body: &impl Serialize,
    retryable: &[u16],
) -> Result<Incoming> {
    let mut attempt = 0;
    loop {
        let response = send(client.request(Method::POST, path)?.json(body)).await?;
        if attempt >= 3 || !retryable.contains(&response.status().as_u16()) {
            return Ok(response);
        }
        let delay = retry_after_seconds(response.headers().get(header::RETRY_AFTER))
            .map_or(1 << attempt, |value| value.min(60));
        drop(response);
        tokio::time::sleep(Duration::from_secs(delay)).await;
        attempt += 1;
    }
}

fn token_count(value: &Value) -> u64 {
    if let Some(value) = value.as_u64() {
        return value;
    }
    value
        .as_f64()
        .filter(|value| (0.0..u64::MAX as f64).contains(value) && value.fract() == 0.0)
        .map_or(0, |value| value as u64)
}

fn add(
    batch: &mut Batch,
    vectors: Vec<Embedding>,
    expected: usize,
    dims: Option<NonZeroUsize>,
    prompt: u64,
    total: u64,
) -> Result<()> {
    let inferred = batch
        .embeddings
        .first()
        .or_else(|| vectors.first())
        .and_then(|e| NonZeroUsize::new(e.as_slice().len()));
    if vectors.len() != expected
        || vectors.iter().any(|vector| {
            dims.or(inferred)
                .is_some_and(|dimension| vector.validate_dimension(dimension).is_err())
        })
    {
        return Err(HttpError::InvalidResponse);
    }
    batch.usage.prompt_tokens = batch
        .usage
        .prompt_tokens
        .checked_add(prompt)
        .ok_or(HttpError::InvalidResponse)?;
    batch.usage.total_tokens = batch
        .usage
        .total_tokens
        .checked_add(total)
        .ok_or(HttpError::InvalidResponse)?;
    batch.embeddings.extend(vectors);
    Ok(())
}
