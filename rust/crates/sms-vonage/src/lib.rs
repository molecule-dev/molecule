//! Vonage delivery with provider callbacks and ordered bulk results.

use std::time::Duration;

use async_trait::async_trait;
use molecule_api::{
    secrets::SecretValue,
    sms::{DeliveryStatus, SendOptions, SendResult, SmsError, SmsProvider, Status},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use reqwest::{Method, header};
use serde::Deserialize;
use url::{Url, form_urlencoded};

const DEFAULT_ENDPOINT: &str = "https://rest.nexmo.com";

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
    credentials: Option<Credentials>,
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
        let credentials = key
            .zip(secret)
            .filter(|(key, secret)| !key.expose().is_empty() && !secret.expose().is_empty())
            .map(|(key, secret)| Credentials { key, secret });
        Ok(Self {
            http,
            credentials,
            from: options.from,
        })
    }

    pub fn from_env() -> Result<Self, SmsError> {
        Self::new(
            std::env::var("VONAGE_API_KEY").ok().map(SecretValue::new),
            std::env::var("VONAGE_API_SECRET")
                .ok()
                .map(SecretValue::new),
            Options {
                from: std::env::var("VONAGE_FROM_NUMBER").ok(),
                ..Options::default()
            },
        )
    }
}

#[async_trait]
impl SmsProvider for Vonage {
    async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsError> {
        let credentials = self.credentials.as_ref().ok_or(SmsError::Unavailable)?;
        let from = options
            .and_then(|options| options.from.as_deref())
            .or(self.from.as_deref())
            .filter(|from| !from.is_empty())
            .ok_or(SmsError::InvalidMessage)?;
        if to.is_empty()
            || message.is_empty()
            || options.is_some_and(|options| options.scheduled_at.is_some())
        {
            return Err(SmsError::InvalidMessage);
        }
        let callback = options.and_then(|options| options.callback_url.as_deref());
        let body = payload(credentials, to, from, message, callback)?;
        let response = send(
            self.http
                .request(Method::POST, &["sms", "json"])
                .map_err(|_| SmsError::Unavailable)?
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(body),
        )
        .await
        .map_err(|_| SmsError::Unavailable)?;
        let response: ProviderResponse =
            json(accepted(response).map_err(|_| SmsError::Unavailable)?)
                .await
                .map_err(|_| SmsError::Unavailable)?;
        let message = response
            .messages
            .into_iter()
            .next()
            .ok_or(SmsError::Unavailable)?;
        if message.status != "0" {
            return Err(SmsError::Unavailable);
        }
        Ok(SendResult {
            id: message
                .id
                .filter(|id| !id.is_empty())
                .ok_or(SmsError::Unavailable)?,
            status: Status::Queued,
            to: message.to.unwrap_or_else(|| to.to_owned()),
        })
    }

    async fn status(&self, _id: &str) -> Result<DeliveryStatus, SmsError> {
        Err(SmsError::Unavailable)
    }
}

fn payload(
    credentials: &Credentials,
    to: &str,
    from: &str,
    message: &str,
    callback: Option<&str>,
) -> Result<String, SmsError> {
    let mut form = form_urlencoded::Serializer::new(String::new());
    let receiver = to
        .strip_prefix('+')
        .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_digit()))
        .unwrap_or(to);
    form.append_pair("api_key", credentials.key.expose())
        .append_pair("api_secret", credentials.secret.expose())
        .append_pair("to", receiver)
        .append_pair("from", from)
        .append_pair("text", message);
    if !message.is_ascii() {
        form.append_pair("type", "unicode");
    }
    if let Some(callback) = callback {
        let parsed = Url::parse(callback).map_err(|_| SmsError::InvalidMessage)?;
        if !matches!(parsed.scheme(), "http" | "https")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(SmsError::InvalidMessage);
        }
        form.append_pair("callback", callback)
            .append_pair("status-report-req", "true");
    }
    Ok(form.finish())
}

#[derive(Deserialize)]
struct ProviderResponse {
    messages: Vec<ProviderMessage>,
}

#[derive(Deserialize)]
struct ProviderMessage {
    #[serde(rename = "message-id", alias = "messageId")]
    id: Option<String>,
    status: String,
    to: Option<String>,
}
