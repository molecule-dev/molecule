//! Mixpanel analytics events, user profiles and group properties.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::DateTime;
use http::Method;
use molecule_api::analytics::{Analytics, AnalyticsError, Event, PageView, Properties, User};
use molecule_api::http::HttpError;
use molecule_api::logger::{Console, Entry, Level, Logger};
use molecule_api::secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue};
use molecule_api_http::{ServiceClient, accepted, json, send};
use serde::Deserialize;
use serde_json::{Value, json as value};
use url::Url;

const TOKEN: &str = "MIXPANEL_TOKEN";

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
    token: Option<SecretValue>,
    group_type: String,
    logger: Arc<dyn Logger>,
    debug: bool,
}

impl Mixpanel {
    /// Publish the project token definition for application configuration reports.
    pub fn register_secrets(definitions: &Definitions) {
        let mut token = Definition::required(
            TOKEN,
            "Mixpanel project token — Copy the Project Token from Mixpanel → Project Settings → Access Keys.",
        );
        token.help_url = Some("https://mixpanel.com/settings/project".into());
        definitions.register(token);
    }

    /// Validate the options and configure a client with origin-pinned requests.
    pub fn new(token: Option<String>, options: Options) -> Result<Self, HttpError> {
        Self::new_with_logger(token, options, Arc::new(Console), false)
    }

    /// Use the application's logger and optionally record the requested ingestion operation.
    pub fn new_with_logger(
        token: Option<String>,
        options: Options,
        logger: Arc<dyn Logger>,
        debug: bool,
    ) -> Result<Self, HttpError> {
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
        let token = token
            .filter(|token| !token.is_empty())
            .map(SecretValue::new);
        if token.is_none() {
            let definitions = Definitions::default();
            Self::register_secrets(&definitions);
            let message = ConfigNotConfigured::new(TOKEN, Some("analytics")).describe(&definitions);
            logger.emit(Entry {
                level: Level::Warn,
                message: &message,
                fields: &Properties::new(),
            });
        }
        Ok(Self {
            client,
            token,
            group_type: options.group_type,
            logger,
            debug,
        })
    }

    /// Load the project token and optional group type from the process environment.
    pub fn from_env() -> Result<Self, HttpError> {
        let token = std::env::var(TOKEN).ok();
        let mut options = Options::default();
        if let Ok(group) = std::env::var("MIXPANEL_GROUP_TYPE") {
            options.group_type = group;
        }
        Self::new(token, options)
    }

    async fn emit(&self, path: &str, record: Value) -> Result<(), AnalyticsError> {
        if self.debug {
            let fields = Properties::from_iter([("operation".to_owned(), path.into())]);
            self.logger.emit(Entry {
                level: Level::Debug,
                message: "Sending Mixpanel analytics",
                fields: &fields,
            });
        }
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
        if properties
            .get("time")
            .is_some_and(|time| !time.is_number() && truthy(time))
        {
            return Err(AnalyticsError::Transport(HttpError::InvalidRequest));
        }
        properties.insert("token".to_owned(), token.into());
        self.emit("track", value!({"event": event, "properties": properties}))
            .await
    }

    async fn set_profile(
        &self,
        endpoint: &str,
        mut record: Properties,
        mut properties: Properties,
    ) -> Result<(), AnalyticsError> {
        if let Some(ip) = properties.remove("ip") {
            record.insert("$ip".to_owned(), ip);
        }
        if properties.get("$ignore_time").is_some_and(truthy) {
            record.extend(
                properties
                    .remove("$ignore_time")
                    .map(|value| ("$ignore_time".to_owned(), value)),
            );
        }
        record.insert("$set".to_owned(), Value::Object(properties));
        self.emit(endpoint, Value::Object(record)).await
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

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[async_trait]
impl Analytics for Mixpanel {
    async fn identify(&self, user: User) -> Result<(), AnalyticsError> {
        let Some(token) = &self.token else {
            return Ok(());
        };
        let mut properties = fields([("$email", user.email), ("$name", user.name)]);
        properties.extend(user.traits.unwrap_or_default());
        self.set_profile(
            "engage",
            Properties::from_iter([
                ("$token".to_owned(), token.expose().into()),
                ("$distinct_id".to_owned(), user.user_id.into()),
            ]),
            properties,
        )
        .await
    }

    async fn track(&self, event: Event) -> Result<(), AnalyticsError> {
        let Some(token) = &self.token else {
            return Ok(());
        };
        let mut properties = fields([("distinct_id", event.user_id.or(event.anonymous_id))]);
        if let Some(timestamp) = event.timestamp {
            let timestamp = DateTime::parse_from_rfc3339(&timestamp)
                .map_err(|_| AnalyticsError::Transport(HttpError::InvalidRequest))?;
            properties.insert("time".to_owned(), timestamp.timestamp().into());
        }
        properties.extend(event.properties.unwrap_or_default());
        self.track_record(token.expose(), &event.name, properties)
            .await
    }

    async fn page(&self, page: PageView) -> Result<(), AnalyticsError> {
        let Some(token) = &self.token else {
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
        self.track_record(token.expose(), "Page View", properties)
            .await
    }

    async fn group(&self, id: &str, traits: Option<Properties>) -> Result<(), AnalyticsError> {
        let Some(token) = &self.token else {
            return Ok(());
        };
        self.set_profile(
            "groups",
            Properties::from_iter([
                ("$token".to_owned(), token.expose().into()),
                ("$group_key".to_owned(), self.group_type.as_str().into()),
                ("$group_id".to_owned(), id.into()),
            ]),
            traits.unwrap_or_default(),
        )
        .await
    }
}
