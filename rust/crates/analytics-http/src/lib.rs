//! Best-effort analytics delivery to an explicitly configured HTTP endpoint.

use std::panic::{RefUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use http::{Request, Uri, header};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api_http::Fetch;
use serde::Serialize;
use url::Url;

/// Observer for redacted transport errors encountered while emitting events.
pub type ErrorObserver = dyn Fn(HttpError) + RefUnwindSafe + Send + Sync;

/// Endpoint, event source, and request deadline.
pub struct Config {
    pub endpoint: Option<String>,
    pub source: String,
    pub timeout: Duration,
    pub on_error: Option<Arc<ErrorObserver>>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            endpoint: None,
            source: "unknown".to_owned(),
            timeout: Duration::from_secs(5),
            on_error: None,
        }
    }
}

impl Config {
    /// Read the optional first-party endpoint from `MOLECULE_ANALYTICS_URL`.
    pub fn from_env() -> Self {
        Self {
            endpoint: std::env::var("MOLECULE_ANALYTICS_URL")
                .ok()
                .filter(|url| !url.is_empty()),
            ..Self::default()
        }
    }
}

/// Sends analytics as one JSON document per call and absorbs delivery failures.
pub struct HttpAnalytics {
    config: Config,
    endpoint: Option<Uri>,
    client: Fetch,
}

impl HttpAnalytics {
    /// Validate the target URL and configure a client with redirects disabled.
    /// Without an endpoint, the provider has no network side effects.
    pub fn new(mut config: Config) -> Result<Self, HttpError> {
        let endpoint = config
            .endpoint
            .take()
            .map(|value| endpoint(&value))
            .transpose()?;
        let client = Fetch::new(config.timeout)?;
        Ok(Self {
            config,
            endpoint,
            client,
        })
    }

    async fn emit(&self, kind: Kind, event: impl Serialize) {
        let Some(endpoint) = &self.endpoint else {
            return;
        };
        let attempt = self.send(endpoint, kind, event).await;
        if let (Err(error), Some(observer)) = (attempt, self.config.on_error.as_ref()) {
            let _ = catch_unwind(|| observer(error));
        }
    }

    async fn send(
        &self,
        endpoint: &Uri,
        kind: Kind,
        event: impl Serialize,
    ) -> Result<(), HttpError> {
        let bytes = serde_json::to_vec(&WirePayload {
            kind,
            source: &self.config.source,
            sent_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            event,
        })
        .map_err(|_| HttpError::InvalidRequest)?;
        let request = Request::post(endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .body(bytes)
            .map_err(|_| HttpError::InvalidRequest)?;
        self.client.request(request, None).await?;
        Ok(())
    }
}

fn endpoint(value: &str) -> Result<Uri, HttpError> {
    let url = Url::parse(value).map_err(|_| HttpError::InvalidConfiguration)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(HttpError::InvalidConfiguration);
    }
    url.as_str()
        .parse()
        .map_err(|_| HttpError::InvalidConfiguration)
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Identify,
    Track,
    Page,
    Group,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WirePayload<'a, T> {
    kind: Kind,
    source: &'a str,
    sent_at: String,
    event: T,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group<'a> {
    group_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    traits: Option<Properties>,
}

#[async_trait]
impl Analytics for HttpAnalytics {
    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        self.emit(Kind::Identify, user).await;
        Ok(())
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.emit(Kind::Track, event).await;
        Ok(())
    }

    async fn page(&self, page: PageView) -> Result<(), AnalyticsError> {
        self.emit(Kind::Page, page).await;
        Ok(())
    }

    async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), AnalyticsError> {
        self.emit(
            Kind::Group,
            Group {
                group_id: id,
                traits,
            },
        )
        .await;
        Ok(())
    }
}
