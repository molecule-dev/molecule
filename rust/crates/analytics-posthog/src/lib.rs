//! PostHog ingestion for events, profiles, page views, and groups.

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{Request, Uri, header};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api::logger::{Entry, Level, Logger};
use molecule_api::secrets::{Definition, Definitions, SecretValue};
use molecule_api_http::Fetch;
use serde::Serialize;
use serde_json::{
    Map, Value,
    value::{RawValue, to_raw_value},
};
use url::Url;
use uuid::Uuid;

mod buffer;

pub use buffer::BufferOptions;
use buffer::Buffered;

const API_KEY: &str = "POSTHOG_API_KEY";

/// Ingestion host, group name, and request deadline.
pub struct Options {
    pub host: String,
    pub group_type: String,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            host: "https://us.i.posthog.com".to_owned(),
            group_type: "company".to_owned(),
            timeout: Duration::from_secs(5),
        }
    }
}

/// A PostHog analytics provider. Missing credentials disable delivery.
pub struct PostHog {
    delivery: Option<Delivery>,
    group_type: String,
}

enum Delivery {
    Direct(Ingest),
    Buffered(Buffered),
}

struct Ingest {
    http: Fetch,
    endpoint: Uri,
    api_key: SecretValue,
}

impl PostHog {
    /// Publish the project credential and ingestion host in configuration reports.
    pub fn register_secrets(definitions: &Definitions) {
        let mut key = Definition::required(
            API_KEY,
            "PostHog project API key — Copy the Project API key from PostHog → Project settings.",
        );
        key.example = Some("phc_...".into());
        key.help_url = Some("https://app.posthog.com/settings/project".into());
        definitions.register(key);
        let mut host = Definition::required(
            "POSTHOG_HOST",
            "PostHog host — Origin of your PostHog instance (US cloud, EU cloud, or self-hosted).",
        );
        host.required = false;
        host.example = Some("https://us.i.posthog.com".into());
        host.default = Some(SecretValue::new("https://app.posthog.com"));
        definitions.register(host);
    }

    /// Validate the ingress host and construct a bounded HTTP client.
    pub fn new(api_key: Option<String>, options: Options) -> Result<Self, HttpError> {
        let mut endpoint =
            Url::parse(&options.host).map_err(|_| HttpError::InvalidConfiguration)?;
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
            || options.group_type.is_empty()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        endpoint
            .path_segments_mut()
            .map_err(|_| HttpError::InvalidConfiguration)?
            .pop_if_empty()
            .extend(["batch", ""]);
        let endpoint = endpoint
            .as_str()
            .parse()
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let http = Fetch::new(options.timeout)?;
        let delivery = api_key.filter(|key| !key.is_empty()).map(|api_key| {
            Delivery::Direct(Ingest {
                http,
                endpoint,
                api_key: SecretValue::new(api_key),
            })
        });
        Ok(Self {
            delivery,
            group_type: options.group_type,
        })
    }

    /// Buffer events with bounded queue and batch settings. Call `shutdown` to
    /// confirm delivery before stopping the application runtime.
    pub fn buffered(
        api_key: Option<String>,
        options: Options,
        buffer: BufferOptions,
    ) -> Result<Self, HttpError> {
        let mut provider = Self::new(api_key, options)?;
        if let Some(Delivery::Direct(ingest)) = provider.delivery.take() {
            provider.delivery = Some(Delivery::Buffered(Buffered::new(ingest, buffer)?));
        }
        Ok(provider)
    }

    /// Buffer events like [`Self::buffered`], logging one actionable warning
    /// naming `POSTHOG_API_KEY` when credentials are missing so callers do not
    /// experience silent no-op delivery without a log breadcrumb.
    pub fn buffered_with_logger(
        api_key: Option<String>,
        options: Options,
        buffer: BufferOptions,
        logger: &dyn Logger,
    ) -> Result<Self, HttpError> {
        let provider = Self::buffered(api_key, options, buffer)?;
        if !provider.is_enabled() {
            let fields = Map::from_iter([("key".to_owned(), Value::String(API_KEY.to_owned()))]);
            logger.emit(Entry {
                level: Level::Warn,
                message: "[analytics] POSTHOG_API_KEY is not configured; PostHog analytics delivery is disabled.",
                fields: &fields,
            });
        }
        Ok(provider)
    }

    /// Whether delivery is active (an API key was provided).
    pub fn is_enabled(&self) -> bool {
        self.delivery.is_some()
    }

    /// Read credentials, host, and group type from the environment and start
    /// the default buffered provider on the current Tokio runtime.
    pub fn from_env() -> Result<Self, HttpError> {
        Self::from_env_with(|key| std::env::var(key).ok())
    }

    /// Read credentials, host, and group type via a custom environment lookup
    /// and start the default buffered provider on the current Tokio runtime.
    pub fn from_env_with<F>(lookup: F) -> Result<Self, HttpError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let mut options = Options::default();
        if let Some(host) = lookup("POSTHOG_HOST").filter(|value| !value.is_empty()) {
            options.host = host;
        }
        if let Some(group) = lookup("POSTHOG_GROUP_TYPE").filter(|value| !value.is_empty()) {
            options.group_type = group;
        }
        Self::buffered(lookup(API_KEY), options, BufferOptions::default())
    }

    /// Stop accepting buffered events and confirm queued deliveries.
    pub async fn shutdown(&self) -> Result<(), AnalyticsError> {
        if let Some(Delivery::Buffered(buffered)) = &self.delivery {
            buffered
                .shutdown()
                .await
                .map_err(AnalyticsError::Transport)?;
        }
        Ok(())
    }

    async fn emit(&self, mut event: Record) -> Result<(), AnalyticsError> {
        let Some(delivery) = &self.delivery else {
            return Ok(());
        };
        if matches!(delivery, Delivery::Buffered(_)) {
            event.uuid = Some(Uuid::now_v7());
            let timestamp = match event.timestamp.as_deref() {
                Some(timestamp) => DateTime::parse_from_rfc3339(timestamp)
                    .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?
                    .to_utc(),
                None => Utc::now(),
            };
            event.timestamp = Some(timestamp.to_rfc3339_opts(SecondsFormat::Millis, true));
            if event.event == "$identify" {
                event
                    .properties
                    .insert("$set_once".into(), Value::Object(Properties::new()));
            }
            event.properties.extend([
                ("$lib".into(), "molecule-rust".into()),
                ("$lib_version".into(), env!("CARGO_PKG_VERSION").into()),
                ("$is_server".into(), true.into()),
                ("$geoip_disable".into(), true.into()),
            ]);
        }
        let event = to_raw_value(&event)
            .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?;
        match delivery {
            Delivery::Direct(ingest) => ingest.send(&[event]).await,
            Delivery::Buffered(buffered) => buffered.send(event),
        }
        .map_err(AnalyticsError::Transport)
    }
}

impl Ingest {
    async fn send(&self, events: &[Box<RawValue>]) -> Result<(), HttpError> {
        let bytes = serde_json::to_vec(&Batch {
            api_key: self.api_key.expose(),
            batch: events,
        })
        .map_err(|_| HttpError::InvalidRequest)?;
        let request = Request::post(&self.endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .body(bytes)
            .map_err(|_| HttpError::InvalidRequest)?;
        self.http.request(request, None).await?;
        Ok(())
    }
}

#[derive(Serialize)]
struct Batch<'a> {
    api_key: &'a str,
    batch: &'a [Box<RawValue>],
}

#[derive(Serialize)]
struct Record {
    event: String,
    distinct_id: String,
    properties: Properties,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uuid: Option<Uuid>,
}

fn fields<const N: usize>(values: [(&str, Option<String>); N]) -> Properties {
    values
        .into_iter()
        .filter_map(|(name, value)| value.map(|value| (name.to_owned(), Value::String(value))))
        .collect()
}

fn identity(user: Option<String>, anonymous: Option<String>) -> String {
    user.or(anonymous).unwrap_or_else(|| "anonymous".to_owned())
}

#[async_trait]
impl Analytics for PostHog {
    async fn flush(&self) -> Result<(), AnalyticsError> {
        if let Some(Delivery::Buffered(buffered)) = &self.delivery {
            buffered.flush().await.map_err(AnalyticsError::Transport)?;
        }
        Ok(())
    }

    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        let mut set = fields([("email", user.email), ("name", user.name)]);
        set.extend(user.traits.unwrap_or_default());
        let properties = Properties::from_iter([("$set".to_owned(), Value::Object(set))]);
        self.emit(Record {
            event: "$identify".to_owned(),
            distinct_id: user.user_id,
            properties,
            timestamp: None,
            uuid: None,
        })
        .await
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.emit(Record {
            event: event.name,
            distinct_id: identity(event.user_id, event.anonymous_id),
            properties: event.properties.unwrap_or_default(),
            timestamp: event.timestamp,
            uuid: None,
        })
        .await
    }

    async fn page(&self, page: PageView) -> Result<(), AnalyticsError> {
        let mut properties = fields([
            ("$current_url", page.url),
            ("$pathname", page.path),
            ("$referrer", page.referrer),
            ("page_name", page.name),
            ("page_category", page.category),
        ]);
        properties.extend(page.properties.unwrap_or_default());
        self.emit(Record {
            event: "$pageview".to_owned(),
            distinct_id: identity(page.user_id, page.anonymous_id),
            properties,
            timestamp: None,
            uuid: None,
        })
        .await
    }

    async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), AnalyticsError> {
        let properties = Properties::from_iter([
            ("$group_type".to_owned(), self.group_type.as_str().into()),
            ("$group_key".to_owned(), id.into()),
            (
                "$group_set".to_owned(),
                Value::Object(traits.unwrap_or_default()),
            ),
        ]);
        self.emit(Record {
            event: "$groupidentify".to_owned(),
            distinct_id: format!("${}_{}", self.group_type, id),
            properties,
            timestamp: None,
            uuid: None,
        })
        .await
    }
}
