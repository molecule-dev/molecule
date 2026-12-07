//! PostHog ingestion for events, profiles, page views, and groups.

use std::time::Duration;

use async_trait::async_trait;
use http::{Request, Uri, header};
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::http::{HttpClient, HttpError};
use molecule_api_http::Fetch;
use serde::Serialize;
use serde_json::Value;
use url::Url;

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
    http: Fetch,
    endpoint: Uri,
    api_key: Option<String>,
    group_type: String,
}

impl PostHog {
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
        Ok(Self {
            http: Fetch::new(options.timeout)?,
            endpoint,
            api_key: api_key.filter(|key| !key.is_empty()),
            group_type: options.group_type,
        })
    }

    /// Read PostHog credentials, the configured host, and group type from the environment.
    pub fn from_env() -> Result<Self, HttpError> {
        let mut options = Options::default();
        if let Ok(host) = std::env::var("POSTHOG_HOST") {
            options.host = host;
        }
        if let Ok(group) = std::env::var("POSTHOG_GROUP_TYPE") {
            options.group_type = group;
        }
        Self::new(std::env::var("POSTHOG_API_KEY").ok(), options)
    }

    async fn emit(&self, event: Record) -> Result<(), AnalyticsError> {
        let Some(api_key) = self.api_key.as_deref() else {
            return Ok(());
        };
        let bytes = serde_json::to_vec(&Batch {
            api_key,
            batch: [event],
        })
        .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?;
        let request = Request::post(&self.endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .body(bytes)
            .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?;
        self.http
            .request(request, None)
            .await
            .map_err(AnalyticsError::Transport)?;
        Ok(())
    }
}

#[derive(Serialize)]
struct Batch<'a> {
    api_key: &'a str,
    batch: [Record; 1],
}

#[derive(Serialize)]
struct Record {
    event: String,
    distinct_id: String,
    properties: Properties,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp: Option<String>,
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
    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        let mut set = fields([("email", user.email), ("name", user.name)]);
        set.extend(user.traits.unwrap_or_default());
        let properties = Properties::from_iter([("$set".to_owned(), Value::Object(set))]);
        self.emit(Record {
            event: "$identify".to_owned(),
            distinct_id: user.user_id,
            properties,
            timestamp: None,
        })
        .await
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        self.emit(Record {
            event: event.name,
            distinct_id: identity(event.user_id, event.anonymous_id),
            properties: event.properties.unwrap_or_default(),
            timestamp: event.timestamp,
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
            distinct_id: format!("$group_{}_{}", self.group_type, id),
            properties,
            timestamp: None,
        })
        .await
    }
}
