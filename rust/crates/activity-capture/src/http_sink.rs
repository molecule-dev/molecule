use std::borrow::Cow;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use http::{HeaderValue, Method, Request, header};
use molecule_api::activity::{ActivityEvent, ActivityFuture, ActivitySink};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api_http::{Fetch, ai_transport::secure_endpoint};
use url::Url;

/// Explicit options for the configured ingest URL and credentials.
/// Omitted options are resolved from the process environment when an event is recorded.
#[derive(Default)]
pub struct HttpSinkOptions {
    pub url: Option<String>,
    pub token: Option<String>,
    pub app_id: Option<String>,
}

/// Best-effort JSON activity capture with no default remote destination.
pub struct HttpSink {
    http: Fetch,
    options: HttpSinkOptions,
    failures: AtomicU64,
}

impl HttpSink {
    pub fn new(options: HttpSinkOptions) -> Result<Self, HttpError> {
        Ok(Self {
            http: Fetch::new(Duration::from_secs(5))?,
            options,
            failures: AtomicU64::default(),
        })
    }

    /// Count failed ingest calls without exposing event content, URLs, or credentials.
    pub fn failed_record_count(&self) -> u64 {
        self.failures.load(Ordering::Relaxed)
    }

    async fn post(&self, event: ActivityEvent) -> Result<(), HttpError> {
        let destination = configured(self.options.url.as_deref(), "MOLECULE_ACTIVITY_URL");
        let Some(destination) = destination else {
            return Ok(());
        };
        let url = Url::parse(&destination).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) {
            return Err(HttpError::InvalidConfiguration);
        }
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(url.as_str())
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(token) = configured(self.options.token.as_deref(), "MOLECULE_VAULT_TOKEN") {
            let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| HttpError::InvalidConfiguration)?;
            value.set_sensitive(true);
            request = request.header(header::AUTHORIZATION, value);
        }
        if let Some(id) = configured(self.options.app_id.as_deref(), "MOLECULE_APP_ID") {
            request = request.header("x-molecule-app-id", id.as_ref());
        }
        let body = serde_json::to_vec(&event).map_err(|_| HttpError::InvalidRequest)?;
        let request = request.body(body).map_err(|_| HttpError::InvalidRequest)?;
        let result = self.http.request(request, None).await?;
        if !result.status().is_success() {
            return Err(HttpError::Rejected(result.status().as_u16()));
        }
        Ok(())
    }
}

fn configured<'a>(value: Option<&'a str>, variable: &str) -> Option<Cow<'a, str>> {
    value
        .map(Cow::Borrowed)
        .or_else(|| std::env::var(variable).ok().map(Cow::Owned))
        .filter(|value| !value.is_empty())
}

impl ActivitySink for HttpSink {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            if self.post(event).await.is_err() {
                self.failures.fetch_add(1, Ordering::Relaxed);
            }
            Ok(())
        })
    }
}
