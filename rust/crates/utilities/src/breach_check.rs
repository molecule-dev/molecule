//! Privacy-preserving password checks using the Pwned Passwords range API.

use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use http::{HeaderValue, Request, header};
use molecule_api::cache::{self, Cache, CacheError};
use molecule_api::http::{HttpClient, HttpError};
use serde_json::Value;
use sha1::{Digest, Sha1};
use url::Url;

/// A locally calculated SHA-1 range prefix and suffix. Only the prefix leaves the process.
pub struct Sha1Split {
    pub prefix: String,
    pub suffix: String,
}

/// Calculate the range prefix and local comparison suffix for a candidate password.
pub fn sha1_split(plaintext: &str) -> Sha1Split {
    let digest = format!("{:X}", Sha1::digest(plaintext));
    let (prefix, suffix) = digest.split_at(5);
    Sha1Split {
        prefix: prefix.to_owned(),
        suffix: suffix.to_owned(),
    }
}

/// Find the count for a suffix, with padded and absent entries mapped to zero.
pub fn find_count(body: &str, suffix: &str) -> u64 {
    body.lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(candidate, _)| candidate.eq_ignore_ascii_case(suffix))
        .map_or(0, |(_, count)| {
            let count = count.trim();
            let count = count.strip_prefix('+').unwrap_or(count);
            let digits = count.bytes().take_while(u8::is_ascii_digit).count();
            count[..digits].parse().unwrap_or_default()
        })
}

/// Number of observations reported by the corpus for the candidate password.
#[derive(Debug, Eq, PartialEq)]
pub struct BreachResult {
    pub pwned: bool,
    pub count: u64,
}

/// Range endpoint, padding policy, and cache and request timing options.
pub struct Options {
    pub endpoint: String,
    pub user_agent: String,
    pub padding: bool,
    pub cache_ttl: Duration,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            endpoint: "https://api.pwnedpasswords.com/range".to_owned(),
            user_agent: "molecule-api-breach-check".to_owned(),
            padding: true,
            cache_ttl: Duration::from_secs(60),
            timeout: Duration::from_secs(5),
        }
    }
}

/// A password check failure that omits its input, hash, and range address.
#[derive(Debug)]
pub enum BreachError {
    Http(HttpError),
    Cache(CacheError),
}

impl fmt::Display for BreachError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Http(error) => fmt::Display::fmt(error, formatter),
            Self::Cache(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for BreachError {}

/// Checks candidates through a swappable HTTP bond and optional cache bond.
pub struct BreachChecker {
    http: Arc<dyn HttpClient>,
    cache: Option<Arc<dyn Cache>>,
    endpoint: Url,
    agent: HeaderValue,
    options: Options,
}

impl BreachChecker {
    /// Validate options without sending any password data or making a request.
    pub fn new(
        http: Arc<dyn HttpClient>,
        cache: Option<Arc<dyn Cache>>,
        options: Options,
    ) -> Result<Self, HttpError> {
        let endpoint = Url::parse(options.endpoint.trim_end_matches('/'))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let local = matches!(
            endpoint.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        );
        if !(endpoint.scheme() == "https" || local && endpoint.scheme() == "http")
            || endpoint.host().is_none()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || options.timeout.is_zero()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let agent = HeaderValue::from_str(&options.user_agent)
            .map_err(|_| HttpError::InvalidConfiguration)?;
        Ok(Self {
            http,
            cache,
            endpoint,
            agent,
            options,
        })
    }

    /// Compare the candidate against the cached or fetched range response.
    pub async fn check(&self, plaintext: &str) -> Result<BreachResult, BreachError> {
        let hash = sha1_split(plaintext);
        let mode = if self.options.padding {
            "padded"
        } else {
            "plain"
        };
        let key = format!("breach-check:{}:{mode}", hash.prefix);
        let cached = match self.cache.as_ref() {
            Some(cache) => cache.get(&key).await.map_err(BreachError::Cache)?,
            None => None,
        };
        let body = if let Some(Value::String(body)) = cached {
            body
        } else {
            let body = self.fetch(&hash.prefix).await.map_err(BreachError::Http)?;
            if let Some(cache) = self.cache.as_ref() {
                cache::write(
                    cache.as_ref(),
                    &key,
                    &body,
                    cache::Options {
                        ttl: Some(self.options.cache_ttl),
                        ..cache::Options::default()
                    },
                )
                .await
                .map_err(BreachError::Cache)?;
            }
            body
        };
        let count = find_count(&body, &hash.suffix);
        Ok(BreachResult {
            pwned: count > 0,
            count,
        })
    }

    async fn fetch(&self, prefix: &str) -> Result<String, HttpError> {
        let mut endpoint = self.endpoint.clone();
        endpoint
            .path_segments_mut()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .pop_if_empty()
            .push(prefix);
        let mut request =
            Request::get(endpoint.as_str()).header(header::USER_AGENT, self.agent.clone());
        if self.options.padding {
            request = request.header("add-padding", "true");
        }
        let request = request
            .body(Vec::new())
            .map_err(|_| HttpError::InvalidRequest)?;
        let response = self
            .http
            .request(request, Some(self.options.timeout))
            .await?;
        if !response.status().is_success() {
            return Err(HttpError::Rejected(response.status().as_u16()));
        }
        Ok(String::from_utf8_lossy(response.body()).into_owned())
    }
}
