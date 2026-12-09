use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use http::{Method, header};
use molecule_api::{
    bond::Registry,
    config::CONFIG,
    email::{
        Address, Attachment, Content, EMAILS, EmailError, EmailTransport, Message, Recipients,
        SendFuture, SendResult,
    },
    http::HttpError,
    secrets::{self, ConfigNotConfigured, Definition, Definitions, SecretValue},
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, json as read_json, send};
use serde::Serialize;
use serde_json::Value;
use url::Url;

const API_KEY: &str = "RESEND_API_KEY";
const DEFAULT_FROM: &str = "RESEND_FROM";
const BASE_URL: &str = "RESEND_BASE_URL";

pub fn register_resend_definitions(definitions: &Definitions) {
    let mut key = Definition::required(
        API_KEY,
        "Resend API key — Resend → API Keys → Create API Key (Sending access is enough).",
    );
    key.help_url = Some("https://resend.com/api-keys".to_owned());
    key.example = Some("re_....".to_owned());
    definitions.register(key);

    let mut sender = Definition::required(
        DEFAULT_FROM,
        "Resend default sender — Optional. A from address on a domain verified in Resend → Domains; used when a message has no from address.",
    );
    sender.required = false;
    sender.help_url = Some("https://resend.com/domains".to_owned());
    sender.example = Some("Acme <no-reply@example.com>".to_owned());
    definitions.register(sender);
}

#[derive(Clone)]
pub struct ResendOptions {
    pub base_url: String,
    pub from: Option<Address>,
    pub timeout: Duration,
}

impl Default for ResendOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.resend.com".to_owned(),
            from: None,
            timeout: Duration::from_secs(30),
        }
    }
}

/// Resend transactional email with bounded, redacted HTTP responses.
pub struct Resend {
    client: ServiceClient,
    from: Option<String>,
}

impl Resend {
    pub fn new(key: &str, options: ResendOptions) -> Result<Self, EmailError> {
        let endpoint = Url::parse(&options.base_url).map_err(|_| EmailError::InvalidConfig)?;
        if key.is_empty() || !secure_endpoint(&endpoint) {
            return Err(EmailError::InvalidConfig);
        }
        let from = options
            .from
            .as_ref()
            .map(format_address)
            .transpose()
            .map_err(|_| EmailError::InvalidConfig)?;
        let client = ServiceClient::new(
            endpoint.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {key}"))),
            options.timeout,
        )
        .map_err(|_| EmailError::InvalidConfig)?;
        Ok(Self { client, from })
    }

    pub fn from_environment() -> Result<Self, EmailError> {
        let key = secrets::environment(API_KEY).ok_or(EmailError::InvalidConfig)?;
        let mut options = configured_options(secrets::environment(BASE_URL));
        options.from = default_sender(secrets::environment(DEFAULT_FROM));
        Self::new(key.expose(), options)
    }

    /// Bond the app's Resend transport, resolving its current credentials on each send.
    pub fn application_provider(registry: &Arc<Registry>) -> Arc<dyn EmailTransport> {
        Self::application_provider_with(registry, None)
    }

    /// Supply explicit transport options and resolve the message's credentials from the app.
    pub fn application_provider_with(
        registry: &Arc<Registry>,
        options: Option<ResendOptions>,
    ) -> Arc<dyn EmailTransport> {
        registry.get_or_bond(
            EMAILS,
            Arc::new(ApplicationResend {
                registry: Arc::downgrade(registry),
                options,
            }),
        )
    }
}

struct ApplicationResend {
    registry: Weak<Registry>,
    options: Option<ResendOptions>,
}

impl EmailTransport for ApplicationResend {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let registry = self.registry.upgrade().ok_or(EmailError::InvalidConfig)?;
            let key = crate::require_email_key(&registry, API_KEY).await?;
            let mut options = self.options.clone().unwrap_or_else(|| {
                configured_options(registry.get(CONFIG).map_or_else(
                    || secrets::environment(BASE_URL),
                    |config| config.get(BASE_URL),
                ))
            });
            if message.from.as_str().trim().is_empty() && options.from.is_none() {
                let configured = secrets::get(&registry, DEFAULT_FROM)
                    .await
                    .map_err(|_| EmailError::InvalidConfig)?;
                options.from = Some(default_sender(configured).ok_or_else(|| {
                    EmailError::ConfigNotConfigured(ConfigNotConfigured::new(
                        DEFAULT_FROM,
                        Some("email sending"),
                    ))
                })?);
            }
            Resend::new(key.expose(), options)?.send_mail(message).await
        })
    }
}

fn configured_options(endpoint: Option<SecretValue>) -> ResendOptions {
    let mut options = ResendOptions::default();
    if let Some(endpoint) = endpoint.filter(|value| !value.expose().is_empty()) {
        options.base_url = endpoint.expose().to_owned();
    }
    options
}

fn default_sender(value: Option<SecretValue>) -> Option<Address> {
    value
        .map(|sender| sender.expose().trim().to_owned())
        .filter(|sender| !sender.is_empty())
        .map(Address::Plain)
}

#[derive(Serialize)]
struct Delivery {
    from: String,
    to: Vec<String>,
    subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    html: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    cc: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    bcc: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_to: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    attachments: Vec<WireAttachment>,
}

#[derive(Serialize)]
struct WireAttachment {
    content: String,
    filename: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_id: Option<String>,
}

impl EmailTransport for Resend {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let to = message.to.as_slice();
            if to.is_empty() || message.subject.contains(['\r', '\n']) {
                return Err(EmailError::InvalidMessage);
            }
            let from = if message.from.as_str().trim().is_empty() {
                self.from.clone().ok_or(EmailError::InvalidConfig)?
            } else {
                format_address(&message.from)?
            };
            let payload = Delivery {
                from,
                to: to.iter().map(format_address).collect::<Result<_, _>>()?,
                subject: message.subject,
                text: message.text.filter(|value| !value.is_empty()),
                html: message.html.filter(|value| !value.is_empty()),
                cc: formatted_list(message.cc.as_ref())?,
                bcc: formatted_list(message.bcc.as_ref())?,
                reply_to: message.reply_to.as_ref().map(format_address).transpose()?,
                attachments: message
                    .attachments
                    .into_iter()
                    .map(wire_attachment)
                    .collect::<Result<_, _>>()?,
            };
            let request = self
                .client
                .request(Method::POST, &["emails"])
                .map_err(|_| EmailError::InvalidConfig)?;
            let response = send(request.json(&payload))
                .await
                .map_err(|error| match error {
                    HttpError::TimedOut => EmailError::Timeout,
                    _ => EmailError::ConnectionFailed,
                })?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                return Err(if matches!(status, 401 | 403) {
                    EmailError::AuthFailed
                } else {
                    EmailError::SendFailed
                });
            }
            let message_id = read_json::<Value>(response)
                .await
                .ok()
                .and_then(|data| data["id"].as_str().map(str::to_owned));
            Ok(SendResult {
                accepted: to
                    .iter()
                    .map(|address| address.as_str().to_owned())
                    .collect(),
                rejected: Vec::new(),
                message_id,
                response: Some(status.to_string()),
            })
        })
    }
}

fn format_address(address: &Address) -> Result<String, EmailError> {
    let mailbox = address.as_str();
    if mailbox.trim().is_empty() || mailbox.contains(['\r', '\n']) {
        return Err(EmailError::InvalidMessage);
    }
    let Address::Named {
        name: Some(name), ..
    } = address
    else {
        return Ok(mailbox.to_owned());
    };
    let display = name
        .split(['\r', '\n'])
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let display = display.trim();
    if display.is_empty() {
        return Ok(mailbox.to_owned());
    }
    if display
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b" !#$%&'*+-/=?^_`{|}~.".contains(&byte))
    {
        return Ok(format!("{display} <{mailbox}>"));
    }
    let escaped = display.replace('\\', "\\\\").replace('"', "\\\"");
    Ok(format!("\"{escaped}\" <{mailbox}>"))
}

fn formatted_list(recipients: Option<&Recipients>) -> Result<Vec<String>, EmailError> {
    recipients.map_or_else(
        || Ok(Vec::new()),
        |list| list.as_slice().iter().map(format_address).collect(),
    )
}

fn wire_attachment(attachment: Attachment) -> Result<WireAttachment, EmailError> {
    let bytes = match attachment.content {
        Content::Bytes(bytes) => bytes,
        Content::Text(text) => match attachment
            .encoding
            .as_deref()
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("base64" | "base64url") => {
                let encoded: Vec<_> = text
                    .bytes()
                    .take_while(|&byte| byte != b'=')
                    .filter(|byte| !byte.is_ascii_whitespace())
                    .map(|byte| match byte {
                        b'-' => b'+',
                        b'_' => b'/',
                        _ => byte,
                    })
                    .collect();
                STANDARD_NO_PAD
                    .decode(encoded)
                    .map_err(|_| EmailError::InvalidMessage)?
            }
            Some("hex") => text
                .as_bytes()
                .chunks_exact(2)
                .map_while(|pair| {
                    let high = char::from(pair[0]).to_digit(16)?;
                    let low = char::from(pair[1]).to_digit(16)?;
                    Some((high * 16 + low) as u8)
                })
                .collect(),
            Some("ascii" | "latin1" | "binary") => {
                text.encode_utf16().map(|unit| unit as u8).collect()
            }
            Some("utf16le" | "utf-16le" | "ucs2" | "ucs-2") => {
                text.encode_utf16().flat_map(u16::to_le_bytes).collect()
            }
            _ => text.into_bytes(),
        },
    };
    Ok(WireAttachment {
        content: STANDARD.encode(bytes),
        filename: attachment.filename,
        content_type: attachment.content_type,
        content_id: attachment.cid,
    })
}
