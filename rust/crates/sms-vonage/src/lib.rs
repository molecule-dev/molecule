//! Vonage delivery with provider callbacks and ordered bulk results.

use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{
    secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue},
    sms::{DeliveryStatus, SendOptions, SendResult, SmsError, SmsProvider, Status},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use url::Url;

const DEFAULT_ENDPOINT: &str = "https://rest.nexmo.com";
const API_KEY: &str = "VONAGE_API_KEY";
const API_SECRET: &str = "VONAGE_API_SECRET";
const FROM_NUMBER: &str = "VONAGE_FROM_NUMBER";

pub struct Options {
    pub endpoint: String,
    pub from: Option<String>,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_ENDPOINT.into(),
            from: None,
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Vonage {
    http: ServiceClient,
    credentials: Result<Credentials, ConfigNotConfigured>,
    from: Option<String>,
}

struct Credentials {
    key: SecretValue,
    secret: SecretValue,
}

impl Vonage {
    pub fn new(
        key: Option<SecretValue>,
        secret: Option<SecretValue>,
        options: Options,
    ) -> Result<Self, SmsError> {
        let endpoint = Url::parse(&options.endpoint).map_err(|_| SmsError::Unavailable)?;
        if !secure_endpoint(&endpoint) {
            return Err(SmsError::Unavailable);
        }
        let http = ServiceClient::new(endpoint.as_str(), None, options.timeout)
            .map_err(|_| SmsError::Unavailable)?;
        let credentials = credential(key, API_KEY).and_then(|key| {
            credential(secret, API_SECRET).map(|secret| Credentials { key, secret })
        });
        Ok(Self {
            http,
            credentials,
            from: options.from,
        })
    }

    pub fn from_env() -> Result<Self, SmsError> {
        Self::new(
            std::env::var(API_KEY).ok().map(SecretValue::new),
            std::env::var(API_SECRET).ok().map(SecretValue::new),
            Options {
                from: std::env::var(FROM_NUMBER).ok(),
                ..Options::default()
            },
        )
    }

    /// Register the provider's startup requirements without accessing their values.
    pub fn register_definitions(definitions: &Definitions) {
        for (key, description) in [
            (
                API_KEY,
                "Vonage API key — Copy the API key from the Vonage API Dashboard.",
            ),
            (
                API_SECRET,
                "Vonage API secret — Copy the API secret from the Vonage API Dashboard.",
            ),
        ] {
            let mut definition = Definition::required(key, description);
            definition.help_url = Some("https://dashboard.nexmo.com/".to_owned());
            definitions.register(definition);
        }
        let mut from = Definition::required(
            FROM_NUMBER,
            "Vonage from number — Buy or verify a phone number (or alphanumeric sender ID) in Vonage and use it in E.164 format.",
        );
        from.help_url = Some("https://dashboard.nexmo.com/your-numbers".to_owned());
        from.example = Some("+12025550100".to_owned());
        definitions.register(from);
    }
}

fn credential(
    value: Option<SecretValue>,
    key: &'static str,
) -> Result<SecretValue, ConfigNotConfigured> {
    value
        .filter(|value| !value.expose().is_empty())
        .ok_or_else(|| ConfigNotConfigured::new(key, Some("Vonage SMS")))
}

#[async_trait]
impl SmsProvider for Vonage {
    async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsError> {
        let credentials = self
            .credentials
            .as_ref()
            .map_err(|error| SmsError::NotConfigured(*error))?;
        let from = options
            .and_then(|options| options.from.as_deref())
            .or(self.from.as_deref())
            .filter(|from| !from.is_empty())
            .ok_or_else(|| {
                SmsError::NotConfigured(ConfigNotConfigured::new(FROM_NUMBER, Some("Vonage SMS")))
            })?;
        if options.is_some_and(|options| options.scheduled_at.is_some()) {
            return Err(SmsError::Unsupported);
        }
        if to.is_empty() || message.is_empty() {
            return Err(SmsError::InvalidMessage);
        }
        let callback = options
            .and_then(|options| options.callback_url.as_deref())
            .filter(|value| !value.is_empty())
            .map(validate_callback)
            .transpose()?;
        let body = Payload {
            to,
            from,
            text: message,
            callback,
            report: callback.map(|_| true),
        };
        let response = send(
            self.http
                .request(Method::POST, &["sms", "json"])
                .map_err(|_| SmsError::Unavailable)?
                .basic_auth(credentials.key.expose(), Some(credentials.secret.expose()))
                .json(&body),
        )
        .await
        .map_err(|_| SmsError::Unavailable)?;
        let response: ProviderResponse =
            json(accepted(response).map_err(|_| SmsError::Unavailable)?)
                .await
                .map_err(|_| SmsError::Unavailable)?;
        if let Some(failure) = response
            .messages
            .iter()
            .find(|message| message.status != "0")
        {
            return Err(failure
                .status
                .parse()
                .map_or(SmsError::Unavailable, SmsError::Rejected));
        }
        let message = response
            .messages
            .into_iter()
            .next()
            .ok_or(SmsError::Unavailable)?;
        Ok(SendResult {
            id: message.sdk_id.or(message.wire_id).unwrap_or_default(),
            status: Status::Queued,
            to: message.to.unwrap_or_else(|| to.to_owned()),
        })
    }

    async fn status(&self, _id: &str) -> Result<DeliveryStatus, SmsError> {
        Err(SmsError::Unsupported)
    }
}

fn validate_callback(callback: &str) -> Result<&str, SmsError> {
    let parsed = Url::parse(callback).map_err(|_| SmsError::InvalidMessage)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(SmsError::InvalidMessage);
    }
    Ok(callback)
}

#[derive(Serialize)]
struct Payload<'a> {
    to: &'a str,
    from: &'a str,
    text: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    callback: Option<&'a str>,
    #[serde(rename = "status-report-req", skip_serializing_if = "Option::is_none")]
    report: Option<bool>,
}

#[derive(Deserialize)]
struct ProviderResponse {
    messages: Vec<ProviderMessage>,
}

#[derive(Deserialize)]
struct ProviderMessage {
    #[serde(rename = "message-id")]
    wire_id: Option<String>,
    #[serde(rename = "messageId")]
    sdk_id: Option<String>,
    status: String,
    to: Option<String>,
}
