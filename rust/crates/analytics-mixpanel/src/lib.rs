//! Mixpanel analytics events, user profiles and group properties.

use std::time::Duration;

use async_trait::async_trait;
use chrono::DateTime;
use http::Method;
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::http::HttpError;
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use serde_json::{Value, json as value};
use url::Url;

/// Mixpanel ingestion origin, group key and network deadline.
pub struct Options {
    pub endpoint: String,
    pub group_type: String,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            endpoint: "https://api.mixpanel.com".to_owned(),
            group_type: "company".to_owned(),
            timeout: Duration::from_secs(5),
        }
    }
}

/// A Mixpanel provider. An absent project token leaves the provider disabled.
pub struct Mixpanel {
    client: ServiceClient,
    token: Option<String>,
    group_type: String,
}

impl Mixpanel {
    /// Validate the options and configure a client with origin-pinned requests.
    pub fn new(token: Option<String>, options: Options) -> Result<Self, HttpError> {
        let endpoint =
            Url::parse(&options.endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        let local = matches!(
            endpoint.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        );
        if !(endpoint.scheme() == "https" || local && endpoint.scheme() == "http")
            || options.group_type.is_empty()
        {
            return Err(HttpError::InvalidConfiguration);
        }
        let client = ServiceClient::new(endpoint.as_str(), None, options.timeout)?;
        Ok(Self {
            client,
            token: token.filter(|token| !token.is_empty()),
            group_type: options.group_type,
        })
    }

    /// Load the project token and optional group type from the process environment.
    pub fn from_env() -> Result<Self, HttpError> {
        let token = std::env::var("MIXPANEL_TOKEN").ok();
        let mut options = Options::default();
        if let Ok(group) = std::env::var("MIXPANEL_GROUP_TYPE") {
            options.group_type = group;
        }
        Self::new(token, options)
    }

    async fn emit(&self, path: &str, record: Value) -> Result<(), AnalyticsError> {
        let response = self
            .client
            .request(Method::POST, &[path])
            .map_err(AnalyticsError::Transport)?
            .query(&[("verbose", "1"), ("ip", "0")])
            .json(&[record]);
        let response = accepted(send(response).await.map_err(AnalyticsError::Transport)?)
            .map_err(AnalyticsError::Transport)?;
        let result: Ingest = json(response).await.map_err(AnalyticsError::Transport)?;
        if result.status == 1 {
            Ok(())
        } else {
            Err(AnalyticsError::Transport(HttpError::InvalidResponse))
        }
    }

    async fn track_record(
        &self,
        token: &str,
        event: &str,
        mut properties: Properties,
    ) -> Result<(), AnalyticsError> {
        properties.insert("token".to_owned(), token.into());
        self.emit("track", value!({"event": event, "properties": properties}))
            .await
    }
}

#[derive(Deserialize)]
struct Ingest {
    status: u8,
}

fn fields<const N: usize>(values: [(&str, Option<String>); N]) -> Properties {
    values
        .into_iter()
        .filter_map(|(name, value)| value.map(|value| (name.to_owned(), Value::String(value))))
        .collect()
}

#[async_trait]
impl Analytics for Mixpanel {
    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        let Some(token) = self.token.as_deref() else {
            return Ok(());
        };
        let mut properties = fields([("$email", user.email), ("$name", user.name)]);
        properties.extend(user.traits.unwrap_or_default());
        self.emit(
            "engage",
            value!({"$token":token,"$distinct_id":user.user_id,"$set":properties}),
        )
        .await
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        let Some(token) = self.token.as_deref() else {
            return Ok(());
        };
        let mut properties = fields([("distinct_id", event.user_id.or(event.anonymous_id))]);
        if let Some(timestamp) = event.timestamp {
            let timestamp = DateTime::parse_from_rfc3339(&timestamp)
                .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?;
            properties.insert("time".to_owned(), timestamp.timestamp().into());
        }
        properties.extend(event.properties.unwrap_or_default());
        self.track_record(token, &event.name, properties).await
    }

    async fn page(&self, page: PageView) -> Result<(), AnalyticsError> {
        let Some(token) = self.token.as_deref() else {
            return Ok(());
        };
        let mut properties = fields([
            ("distinct_id", page.user_id.or(page.anonymous_id)),
            ("page_name", page.name),
            ("page_category", page.category),
            ("page_url", page.url),
            ("page_path", page.path),
            ("page_referrer", page.referrer),
        ]);
        properties.extend(page.properties.unwrap_or_default());
        self.track_record(token, "Page View", properties).await
    }

    async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), AnalyticsError> {
        let Some(token) = self.token.as_deref() else {
            return Ok(());
        };
        self.emit(
            "groups",
            value!({"$token":token,"$group_key":self.group_type,
            "$group_id":id,"$set":traits.unwrap_or_default()}),
        )
        .await
    }
}
