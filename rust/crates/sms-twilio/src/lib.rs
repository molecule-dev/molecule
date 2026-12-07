//! Twilio form-encoded SMS delivery and message status queries.

use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
use http::{Method, header};
use molecule_api::sms::{DeliveryStatus, SendOptions, SendResult, SmsError, SmsProvider, Status};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, json, send};
use serde_json::Value;
use url::{Url, form_urlencoded};

pub struct Options {
    pub base_url: String,
    pub from: Option<String>,
    pub timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            base_url: "https://api.twilio.com".to_owned(),
            from: None,
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Twilio {
    http: Option<ServiceClient>,
    account_sid: String,
    from: Option<String>,
}

impl Twilio {
    pub fn new(
        account_sid: Option<&str>,
        token: Option<&str>,
        options: Options,
    ) -> Result<Self, SmsError> {
        let endpoint = Url::parse(&options.base_url).map_err(|_| SmsError::Unavailable)?;
        if !secure_endpoint(&endpoint) || endpoint.query().is_some() {
            return Err(SmsError::Unavailable);
        }
        let account_sid = account_sid.unwrap_or_default().to_owned();
        let http = token
            .filter(|value| !value.is_empty() && !account_sid.is_empty())
            .map(|value| {
                let credential = Some((
                    header::AUTHORIZATION,
                    format!(
                        "Basic {}",
                        STANDARD.encode(format!("{account_sid}:{value}"))
                    ),
                ));
                ServiceClient::new(endpoint.as_str(), credential, options.timeout)
            })
            .transpose()
            .map_err(|_| SmsError::Unavailable)?;
        Ok(Self {
            http,
            account_sid,
            from: options.from,
        })
    }

    pub fn from_env() -> Result<Self, SmsError> {
        let account = std::env::var("TWILIO_ACCOUNT_SID").ok();
        let token = std::env::var("TWILIO_AUTH_TOKEN").ok();
        let options = Options {
            from: std::env::var("TWILIO_FROM_NUMBER").ok(),
            ..Options::default()
        };
        Self::new(account.as_deref(), token.as_deref(), options)
    }

    /// Validate the installed credentials against the read-only Twilio Account resource.
    pub async fn verify_account(&self) -> Result<(), SmsError> {
        let account = format!("{}.json", self.account_sid);
        let data = self
            .request(Method::GET, &["2010-04-01", "Accounts", &account], None)
            .await?;
        if data["sid"].as_str() == Some(self.account_sid.as_str()) {
            Ok(())
        } else {
            Err(SmsError::Unavailable)
        }
    }

    async fn request(
        &self,
        method: Method,
        path: &[&str],
        body: Option<String>,
    ) -> Result<Value, SmsError> {
        let http = self.http.as_ref().ok_or(SmsError::Unavailable)?;
        let mut request = http
            .request(method, path)
            .map_err(|_| SmsError::Unavailable)?;
        if let Some(body) = body {
            request = request
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(body);
        }
        let response = send(request).await.map_err(|_| SmsError::Unavailable)?;
        if response.status().as_u16() == 404 {
            return Err(SmsError::UnknownMessage);
        }
        if !response.status().is_success() {
            return Err(SmsError::Unavailable);
        }
        json::<Value>(response)
            .await
            .map_err(|_| SmsError::Unavailable)
    }
}

#[async_trait]
impl SmsProvider for Twilio {
    async fn send(
        &self,
        to: &str,
        message: &str,
        options: Option<&SendOptions>,
    ) -> Result<SendResult, SmsError> {
        let from = options
            .and_then(|options| options.from.as_deref())
            .or(self.from.as_deref())
            .filter(|from| !from.is_empty())
            .ok_or(SmsError::InvalidMessage)?;
        if to.is_empty() || message.is_empty() {
            return Err(SmsError::InvalidMessage);
        }
        let body = send_form(to, from, message, options);
        let value = self
            .request(
                Method::POST,
                &["2010-04-01", "Accounts", &self.account_sid, "Messages.json"],
                Some(body),
            )
            .await?;
        Ok(SendResult {
            id: required_text(&value, "sid")?.to_owned(),
            status: status(&value),
            to: required_text(&value, "to")?.to_owned(),
        })
    }

    async fn status(&self, id: &str) -> Result<DeliveryStatus, SmsError> {
        if id.is_empty() {
            return Err(SmsError::UnknownMessage);
        }
        let id = format!("{id}.json");
        let value = self
            .request(
                Method::GET,
                &["2010-04-01", "Accounts", &self.account_sid, "Messages", &id],
                None,
            )
            .await?;
        let state = status(&value);
        let delivered_at = if state == Status::Delivered {
            value["date_updated"].as_str().and_then(parse_date)
        } else {
            None
        };
        Ok(DeliveryStatus {
            id: required_text(&value, "sid")?.to_owned(),
            status: state,
            delivered_at,
            error: value["error_message"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
        })
    }
}

fn send_form(to: &str, from: &str, message: &str, options: Option<&SendOptions>) -> String {
    let mut form = form_urlencoded::Serializer::new(String::new());
    form.append_pair("To", to)
        .append_pair("From", from)
        .append_pair("Body", message);
    if let Some(options) = options {
        if let Some(at) = options.scheduled_at {
            form.append_pair("SendAt", &at.to_rfc3339_opts(SecondsFormat::Millis, true))
                .append_pair("ScheduleType", "fixed");
        }
        if let Some(callback) = options.callback_url.as_deref() {
            form.append_pair("StatusCallback", callback);
        }
    }
    form.finish()
}

fn required_text<'a>(value: &'a Value, key: &str) -> Result<&'a str, SmsError> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(SmsError::Unavailable)
}

fn status(value: &Value) -> Status {
    match value["status"].as_str() {
        Some("sending" | "sent") => Status::Sent,
        Some("delivered" | "read") => Status::Delivered,
        Some("failed" | "undelivered" | "canceled") => Status::Failed,
        _ => Status::Queued,
    }
}

fn parse_date(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc2822(value)
        .or_else(|_| DateTime::parse_from_rfc3339(value))
        .ok()
        .map(|value| value.with_timezone(&Utc))
}
