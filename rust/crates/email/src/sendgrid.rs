use std::{sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use http::{Method, header};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    bond::Registry,
    email::{
        Address, EMAILS, EmailError, EmailTransport, Message, Recipients, SendFuture, SendResult,
    },
    http::HttpError,
    secrets::{self, ConfigNotConfigured, Definition, Definitions},
};
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, json as read_json, send};
use serde_json::{Map, Value, json};
use url::Url;

use crate::smtp::{attachment_bytes, is_forbidden_custom_header};

const API_KEY: &str = "SENDGRID_API_KEY";

pub fn register_sendgrid_definitions(definitions: &Definitions) {
    let mut definition = Definition::required(
        API_KEY,
        "SendGrid API key — SendGrid → Settings → API Keys → Create API Key with Mail Send permission.",
    );
    definition.help_url = Some("https://app.sendgrid.com/settings/api_keys".to_owned());
    definition.example = Some("SG....".to_owned());
    definitions.register(definition);
}

pub struct SendGridOptions {
    pub base_url: String,
    pub sandbox: bool,
    pub timeout: Duration,
}

impl Default for SendGridOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.sendgrid.com".to_owned(),
            sandbox: false,
            timeout: Duration::from_secs(30),
        }
    }
}

impl SendGridOptions {
    fn from_environment() -> Self {
        let mut options = Self {
            sandbox: std::env::var("SENDGRID_TEST_MODE").is_ok_and(|value| value == "true"),
            ..Self::default()
        };
        if let Some(url) = std::env::var("SENDGRID_BASE_URL")
            .ok()
            .filter(|url| !url.is_empty())
        {
            options.base_url = url;
        }
        options
    }
}

/// SendGrid REST delivery with optional provider-enforced sandbox validation.
pub struct SendGrid {
    http: ServiceClient,
    sandbox: bool,
    failures: Option<Arc<BondFailures>>,
}

impl SendGrid {
    pub fn new(key: &str, options: SendGridOptions) -> Result<Self, EmailError> {
        let endpoint = Url::parse(&options.base_url).map_err(|_| EmailError::InvalidConfig)?;
        if key.is_empty() || !secure_endpoint(&endpoint) {
            return Err(EmailError::InvalidConfig);
        }
        let http = ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {key}"))),
            options.timeout,
        )
        .map_err(|_| EmailError::InvalidConfig)?;
        Ok(Self {
            http,
            sandbox: options.sandbox,
            failures: None,
        })
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    pub fn from_env() -> Result<Self, EmailError> {
        let key = secrets::environment(API_KEY)
            .filter(|value| !value.expose().is_empty())
            .ok_or(EmailError::ConfigNotConfigured(ConfigNotConfigured::new(
                API_KEY,
                Some("email sending"),
            )))?;
        Self::new(key.expose(), SendGridOptions::from_environment())
    }

    /// Use the application's email provider or resolve and bond SendGrid on first access.
    pub async fn application_provider(
        registry: &Registry,
    ) -> Result<Arc<dyn EmailTransport>, EmailError> {
        Self::application_provider_with(registry, SendGridOptions::from_environment()).await
    }

    /// Resolve the credential from the scoped secrets bond with explicit transport options.
    pub async fn application_provider_with(
        registry: &Registry,
        options: SendGridOptions,
    ) -> Result<Arc<dyn EmailTransport>, EmailError> {
        if let Some(provider) = registry.get(EMAILS) {
            return Ok(provider);
        }
        let key = crate::require_email_key(registry, API_KEY).await?;
        let provider = Self::new(key.expose(), options)?;
        Ok(registry.get_or_bond(EMAILS, Arc::new(provider)))
    }

    /// Validate the installed credential and its sending scope without submitting mail.
    pub async fn verify_send_scope(&self) -> Result<(), EmailError> {
        let request = self
            .http
            .request(Method::GET, &["v3", "scopes"])
            .map_err(|_| EmailError::InvalidConfig)?;
        let response = send(request).await.map_err(|error| match error {
            HttpError::TimedOut => EmailError::Timeout,
            _ => EmailError::ConnectionFailed,
        })?;
        let status = response.status();
        if !status.is_success() {
            return Err(if matches!(status.as_u16(), 401 | 403) {
                EmailError::AuthFailed
            } else {
                EmailError::SendFailed
            });
        }
        let data = read_json::<Value>(response)
            .await
            .map_err(|_| EmailError::SendFailed)?;
        if data["scopes"]
            .as_array()
            .is_some_and(|scopes| scopes.iter().any(|scope| scope == "mail.send"))
        {
            Ok(())
        } else {
            Err(EmailError::AuthFailed)
        }
    }
}

impl EmailTransport for SendGrid {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, http::HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: http::HeaderMap) -> SendFuture<'_> {
        Box::pin(async move {
            let accepted = message
                .to
                .as_slice()
                .iter()
                .map(|address| address.as_str().to_owned())
                .collect();
            let payload = payload(message, &headers, self.sandbox).inspect_err(|_| {
                if let Some(failures) = &self.failures {
                    failures.track(BondFailure {
                        bond: "emails-sendgrid",
                        operation: "prepare",
                        error_name: "EmailMessageError",
                        message: None,
                        detail: None,
                    });
                }
            })?;
            let request = self
                .http
                .request(Method::POST, &["v3", "mail", "send"])
                .map_err(|_| EmailError::InvalidConfig)?;
            let response = send(request.json(&payload)).await.map_err(|error| {
                if let Some(failures) = &self.failures {
                    failures.track(BondFailure {
                        bond: "emails-sendgrid",
                        operation: "send",
                        error_name: "SendGridError",
                        message: None,
                        detail: None,
                    });
                }
                match error {
                    HttpError::TimedOut => EmailError::Timeout,
                    _ => EmailError::ConnectionFailed,
                }
            })?;
            let status = response.status();
            if !status.is_success() {
                if let Some(failures) = &self.failures {
                    failures.track_http("emails-sendgrid", "send", "SendGridHttp", status.as_u16());
                }
                return Err(if matches!(status.as_u16(), 401 | 403) {
                    EmailError::AuthFailed
                } else {
                    EmailError::SendFailed
                });
            }
            Ok(SendResult {
                accepted,
                rejected: Vec::new(),
                message_id: response
                    .headers()
                    .get("x-message-id")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned),
                response: Some(status.as_u16().to_string()),
            })
        })
    }
}

fn address(address: &Address) -> Result<Value, EmailError> {
    let (email, name) = match address {
        Address::Plain(email) => (email, None),
        Address::Named { name, address } => (address, name.as_deref()),
    };
    if email.is_empty() || !one_line(email) || name.is_some_and(|value| !one_line(value)) {
        return Err(EmailError::InvalidMessage);
    }
    let mut value = json!({"email":email});
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        value["name"] = name.into();
    }
    Ok(value)
}

fn recipients(group: &Recipients) -> Result<Vec<Value>, EmailError> {
    group.as_slice().iter().map(address).collect()
}

fn one_line(value: &str) -> bool {
    !value.contains(['\r', '\n'])
}

fn payload(
    message: Message,
    headers: &http::HeaderMap,
    sandbox: bool,
) -> Result<Value, EmailError> {
    if !one_line(&message.subject) || message.to.as_slice().is_empty() {
        return Err(EmailError::InvalidMessage);
    }
    let mut content = Vec::new();
    if let Some(text) = message.text.filter(|value| !value.is_empty()) {
        content.push(json!({"type":"text/plain","value":text}));
    }
    if let Some(html) = message.html.filter(|value| !value.is_empty()) {
        content.push(json!({"type":"text/html","value":html}));
    }
    if content.is_empty() {
        return Err(EmailError::InvalidMessage);
    }
    let mut delivery = json!({"to":recipients(&message.to)?});
    if let Some(cc) = message.cc.filter(|group| !group.as_slice().is_empty()) {
        delivery["cc"] = recipients(&cc)?.into();
    }
    if let Some(bcc) = message.bcc.filter(|group| !group.as_slice().is_empty()) {
        delivery["bcc"] = recipients(&bcc)?.into();
    }
    let mut body = json!({"from":address(&message.from)?,"personalizations":[delivery],"subject":message.subject,"content":content});
    if let Some(reply) = message.reply_to {
        body["reply_to"] = address(&reply)?;
    }
    if !headers.is_empty() {
        let mut custom = Map::new();
        for (key, value) in headers {
            let name = key.as_str();
            if is_forbidden_custom_header(name) {
                return Err(EmailError::InvalidMessage);
            }
            let value = value.to_str().map_err(|_| EmailError::InvalidMessage)?;
            if !one_line(value) {
                return Err(EmailError::InvalidMessage);
            }
            custom.insert(name.to_owned(), value.into());
        }
        body["headers"] = Value::Object(custom);
    }
    if !message.attachments.is_empty() {
        let attachments = message
            .attachments
            .into_iter()
            .map(|attachment| {
                let encoded = STANDARD.encode(attachment_bytes(
                    attachment.content,
                    attachment.encoding.as_deref(),
                )?);
                let cid = attachment.cid.filter(|value| !value.is_empty());
                let mut part = json!({
                    "filename": attachment.filename,
                    "content": encoded,
                    "disposition": if cid.is_some() { "inline" } else { "attachment" }
                });
                if let Some(media) = attachment.content_type.filter(|value| !value.is_empty()) {
                    part["type"] = media.into();
                }
                if let Some(cid) = cid {
                    part["content_id"] = cid.into();
                }
                Ok::<_, EmailError>(part)
            })
            .collect::<Result<Vec<_>, _>>()?;
        body["attachments"] = attachments.into();
    }
    if sandbox {
        body["mail_settings"] = json!({"sandbox_mode":{"enable":true}});
    }
    Ok(body)
}
