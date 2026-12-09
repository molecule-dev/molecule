use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use base64::{
    Engine, alphabet,
    engine::general_purpose::{GeneralPurpose, NO_PAD, STANDARD},
};
use http::header;
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    bond::Registry,
    config::CONFIG,
    email::{
        Address, Attachment, Content, EMAILS, EmailError, EmailTransport, Message, Recipients,
        SendFuture, SendResult,
    },
    http::HttpError,
    secrets::{self, ConfigNotConfigured, Definition, Definitions, SecretValue},
};
use molecule_api_http::{ServiceClient, ai_transport::secure_endpoint};
use url::Url;

mod transport;
pub use transport::{
    ResendApiError, ResendAttachment, ResendError, ResendErrorBody, ResendRequest, ResendResponse,
};

const API_KEY: &str = "RESEND_API_KEY";
const BOND: &str = "emails-resend";
const DEFAULT_FROM: &str = "RESEND_FROM";
const BASE_URL: &str = "RESEND_BASE_URL";
pub const RESEND_DEFAULT_BASE_URL: &str = "https://api.resend.com";
const ATTACHMENT_BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    NO_PAD.with_decode_allow_trailing_bits(true),
);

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
            base_url: RESEND_DEFAULT_BASE_URL.to_owned(),
            from: None,
            timeout: Duration::from_secs(30),
        }
    }
}

/// Resend transactional email with bounded, redacted HTTP responses.
pub struct Resend {
    client: ServiceClient,
    from: Option<String>,
    failures: Option<Arc<BondFailures>>,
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
        Ok(Self {
            client,
            from,
            failures: None,
        })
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
            Arc::new(ResendClient::from_registry(registry, options)),
        )
    }
}

/// Late-bound Resend operations using the current application's credentials and analytics.
pub struct ResendClient {
    registry: Weak<Registry>,
    options: Option<ResendOptions>,
    failures: Arc<BondFailures>,
}

impl EmailTransport for ResendClient {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let transport = self
                .prepare(Some(&message.from))
                .await
                .inspect_err(|_| track_preparation_failure(&self.failures))?;
            transport.send_mail(message).await
        })
    }
}

impl ResendClient {
    pub fn from_registry(registry: &Arc<Registry>, options: Option<ResendOptions>) -> Self {
        Self {
            registry: Arc::downgrade(registry),
            options,
            failures: Arc::new(BondFailures::attached(registry)),
        }
    }

    /// Send a wire request with the app's current API key and endpoint.
    pub async fn send(&self, request: &ResendRequest) -> Result<ResendResponse, ResendError> {
        let transport = self
            .prepare(None)
            .await
            .map_err(|error| match error {
                EmailError::ConfigNotConfigured(error) => ResendError::ConfigNotConfigured(error),
                _ => ResendError::Transport(HttpError::InvalidConfiguration),
            })
            .inspect_err(|_| transport::track_send_failure(&self.failures))?;
        transport.send(request).await
    }

    async fn prepare(&self, sender: Option<&Address>) -> Result<Resend, EmailError> {
        let registry = self.registry.upgrade().ok_or(EmailError::InvalidConfig)?;
        let key = crate::require_email_key(&registry, API_KEY).await?;
        let mut options = self.options.clone().unwrap_or_else(|| {
            configured_options(registry.get(CONFIG).map_or_else(
                || secrets::environment(BASE_URL),
                |config| config.get(BASE_URL),
            ))
        });
        if sender.is_some_and(|sender| sender.as_str().trim().is_empty()) && options.from.is_none()
        {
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
        let mut transport = Resend::new(key.expose(), options)?;
        transport.failures = Some(self.failures.clone());
        Ok(transport)
    }
}

fn track_preparation_failure(failures: &BondFailures) {
    failures.track(BondFailure {
        bond: BOND,
        operation: "prepare",
        error_name: "EmailConfigurationOrMessageError",
        message: None,
        detail: None,
    });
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

impl EmailTransport for Resend {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let (payload, accepted) = self.prepare_message(message).inspect_err(|_| {
                if let Some(failures) = &self.failures {
                    track_preparation_failure(failures);
                }
            })?;
            let delivery = self.send(&payload).await.map_err(|error| match error {
                ResendError::ConfigNotConfigured(error) => EmailError::ConfigNotConfigured(error),
                ResendError::InvalidRequest => EmailError::InvalidMessage,
                ResendError::Transport(HttpError::InvalidConfiguration) => {
                    EmailError::InvalidConfig
                }
                ResendError::Transport(HttpError::TimedOut) => EmailError::Timeout,
                ResendError::Transport(_) => EmailError::ConnectionFailed,
                ResendError::Api(error) if matches!(error.status, 401 | 403) => {
                    EmailError::AuthFailed
                }
                ResendError::Api(_) => EmailError::SendFailed,
            })?;
            Ok(SendResult {
                accepted,
                rejected: Vec::new(),
                message_id: delivery.id,
                response: Some(delivery.status.to_string()),
            })
        })
    }
}

impl Resend {
    fn prepare_message(
        &self,
        message: Message,
    ) -> Result<(ResendRequest, Vec<String>), EmailError> {
        let to = message.to.as_slice();
        if to.is_empty() || message.subject.contains(['\r', '\n']) {
            return Err(EmailError::InvalidMessage);
        }
        let from = if message.from.as_str().trim().is_empty() {
            self.from.clone().ok_or(EmailError::InvalidConfig)?
        } else {
            format_address(&message.from)?
        };
        let request = ResendRequest {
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
        let accepted = to
            .iter()
            .map(|address| address.as_str().to_owned())
            .collect();
        Ok((request, accepted))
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

fn wire_attachment(attachment: Attachment) -> Result<ResendAttachment, EmailError> {
    let bytes = match attachment.content {
        Content::Bytes(bytes) => bytes,
        Content::Text(text) => match attachment
            .encoding
            .as_deref()
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("base64" | "base64url") => {
                let mut encoded: Vec<_> = text
                    .bytes()
                    .take_while(|&byte| byte != b'=')
                    .filter_map(|byte| match byte {
                        b'-' => Some(b'+'),
                        b'_' => Some(b'/'),
                        b'+' | b'/' => Some(byte),
                        byte if byte.is_ascii_alphanumeric() => Some(byte),
                        _ => None,
                    })
                    .collect();
                // Node's Buffer ignores a final sextet when it contains no full byte.
                if encoded.len() % 4 == 1 {
                    encoded.pop();
                }
                ATTACHMENT_BASE64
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
    Ok(ResendAttachment {
        content: STANDARD.encode(bytes),
        filename: attachment.filename,
        content_type: attachment.content_type.filter(|value| !value.is_empty()),
        content_id: attachment.cid.filter(|value| !value.is_empty()),
    })
}
