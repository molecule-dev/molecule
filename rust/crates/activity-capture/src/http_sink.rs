use std::borrow::Cow;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

use http::{HeaderValue, Method, Request, header};
use molecule_api::activity::{ActivityEvent, ActivityFuture, ActivitySink};
use molecule_api::bond::Registry;
use molecule_api::config::{CONFIG, ConfigProvider};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api::logger::{Console, Entry, Level, Logger};
use molecule_api::secrets::environment;
use molecule_api_http::{Fetch, ai_transport::secure_endpoint};
use serde_json::{Map, json};
use url::Url;

/// Explicit options for the configured ingest URL and credentials.
/// Omitted options are resolved from application configuration and the process environment.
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
    application: Weak<Registry>,
    failures: AtomicU64,
}

impl HttpSink {
    pub fn new(options: HttpSinkOptions) -> Result<Self, HttpError> {
        Ok(Self {
            http: Fetch::new(Duration::from_secs(5))?,
            options,
            application: Weak::new(),
            failures: AtomicU64::default(),
        })
    }

    /// Deliver diagnostics through the application's current logger.
    pub fn for_application(
        registry: &Arc<Registry>,
        options: HttpSinkOptions,
    ) -> Result<Self, HttpError> {
        Ok(Self {
            application: Arc::downgrade(registry),
            ..Self::new(options)?
        })
    }

    /// Count failed ingest calls without exposing event content, URLs, or credentials.
    pub fn failed_record_count(&self) -> u64 {
        self.failures.load(Ordering::Relaxed)
    }

    async fn post(
        &self,
        destination: &str,
        config: Option<&dyn ConfigProvider>,
        event: ActivityEvent,
    ) -> Result<(), HttpError> {
        let url = Url::parse(destination).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&url) {
            return Err(HttpError::InvalidConfiguration);
        }
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(url.as_str())
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(token) = configured(
            self.options.token.as_deref(),
            config,
            "MOLECULE_VAULT_TOKEN",
        ) {
            let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| HttpError::InvalidConfiguration)?;
            value.set_sensitive(true);
            request = request.header(header::AUTHORIZATION, value);
        }
        if let Some(id) = configured(self.options.app_id.as_deref(), config, "MOLECULE_APP_ID") {
            request = request.header("x-molecule-app-id", id.as_ref());
        }
        let body = serde_json::to_vec(&event).map_err(|_| HttpError::InvalidRequest)?;
        let request = request.body(body).map_err(|_| HttpError::InvalidRequest)?;
        self.http.request(request, None).await?;
        Ok(())
    }

    fn emit(&self, entry: Entry<'_>) {
        if let Some(registry) = self.application.upgrade() {
            registry.logger().emit(entry);
        } else if entry.level
            >= std::env::var("LOG_LEVEL")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or_default()
        {
            Console.emit(entry);
        }
    }
}

pub(crate) fn configured<'a>(
    value: Option<&'a str>,
    config: Option<&dyn ConfigProvider>,
    variable: &str,
) -> Option<Cow<'a, str>> {
    value
        .map(Cow::Borrowed)
        .or_else(|| {
            config
                .and_then(|config| config.get(variable))
                .or_else(|| environment(variable))
                .map(|value| Cow::Owned(value.expose().to_owned()))
        })
        .filter(|value| !value.is_empty())
}

impl ActivitySink for HttpSink {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            let config = self
                .application
                .upgrade()
                .and_then(|application| application.get(CONFIG));
            let Some(destination) = configured(
                self.options.url.as_deref(),
                config.as_deref(),
                "MOLECULE_ACTIVITY_URL",
            ) else {
                self.emit(Entry {
                    level: Level::Debug,
                    message: "Activity ingest URL is not configured",
                    fields: &Map::new(),
                });
                return Ok(());
            };
            if let Err(error) = self.post(&destination, config.as_deref(), event).await {
                self.failures.fetch_add(1, Ordering::Relaxed);
                let mut fields = Map::new();
                if let HttpError::Rejected(status) = error {
                    fields.insert("status".into(), json!(status));
                }
                self.emit(Entry {
                    level: Level::Warn,
                    message: "Activity event could not be posted",
                    fields: &fields,
                });
            }
            Ok(())
        })
    }
}
