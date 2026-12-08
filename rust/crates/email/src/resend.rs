use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use http::{Method, header};
use molecule_api::{
    email::{
        Address, Attachment, EmailError, EmailTransport, Message, Recipients, SendFuture,
        SendResult,
    },
    http::HttpError,
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint, json as read_json, send};
use serde::Serialize;
use serde_json::Value;
use url::Url;

use crate::smtp::attachment_bytes;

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
        let key = std::env::var("RESEND_API_KEY").map_err(|_| EmailError::InvalidConfig)?;
        let mut options = ResendOptions::default();
        if let Some(url) = std::env::var("RESEND_BASE_URL")
            .ok()
            .filter(|url| !url.is_empty())
        {
            options.base_url = url;
        }
        options.from = std::env::var("RESEND_FROM")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .map(Address::Plain);
        Self::new(&key, options)
    }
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
    Ok(WireAttachment {
        content: STANDARD.encode(attachment_bytes(
            attachment.content,
            attachment.encoding.as_deref(),
        )?),
        filename: attachment.filename,
        content_type: attachment.content_type,
        content_id: attachment.cid,
    })
}
