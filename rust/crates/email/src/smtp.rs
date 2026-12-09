use std::fmt;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use lettre::message::{Attachment, Mailbox, MultiPart, SinglePart, header::ContentType};
use lettre::transport::smtp::authentication::{Credentials, Mechanism};
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport, Tokio1Executor};
use molecule_api::email::{
    Address, Attachment as EmailAttachment, Content, EmailError, EmailTransport, Message,
    SendFuture, SendResult,
};
use uuid::Uuid;

/// The SMTP connection's encryption policy.
#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Security {
    StartTls,
    ImplicitTls,
    PlaintextLoopback,
}

/// Password or XOAUTH2 credentials, without debug or serialization output.
pub enum Authentication {
    Password { user: String, password: String },
    OAuth2 { user: String, access_token: String },
}

/// Connection parameters for a user-supplied SMTP relay.
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    pub security: Security,
    pub auth: Option<Authentication>,
    pub timeout: Duration,
}

/// Stable delivery failure with an optional numeric SMTP reply code.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SmtpError {
    pub code: EmailError,
    pub response_code: Option<u16>,
}

impl fmt::Display for SmtpError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.code, formatter)?;
        if let Some(status) = self.response_code {
            write!(formatter, " (SMTP {status})")?;
        }
        Ok(())
    }
}

impl std::error::Error for SmtpError {}

impl From<EmailError> for SmtpError {
    fn from(code: EmailError) -> Self {
        Self {
            code,
            response_code: None,
        }
    }
}

/// Direct SMTP mail delivery with bounded timeouts and explicit TLS policy.
pub struct Smtp {
    connection: Mutex<Option<AsyncSmtpTransport<Tokio1Executor>>>,
}

impl Smtp {
    /// Prepare a transport. Call `verify` for a dry handshake before sending.
    pub fn new(config: SmtpConfig) -> Result<Self, EmailError> {
        if config.host.is_empty()
            || config
                .host
                .chars()
                .any(|value| value.is_whitespace() || value.is_control())
            || config.port == 0
            || config.timeout.is_zero()
        {
            return Err(EmailError::InvalidConfig);
        }
        let mut builder = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&config.host)
            .port(config.port)
            .timeout(Some(config.timeout));
        let tls = match config.security {
            Security::PlaintextLoopback => {
                let loopback = config.host.eq_ignore_ascii_case("localhost")
                    || config
                        .host
                        .parse::<IpAddr>()
                        .is_ok_and(|value| value.is_loopback());
                if !loopback || config.auth.is_some() {
                    return Err(EmailError::TlsRequired);
                }
                Tls::None
            }
            Security::StartTls => Tls::Required(
                TlsParameters::new(config.host).map_err(|_| EmailError::InvalidConfig)?,
            ),
            Security::ImplicitTls => Tls::Wrapper(
                TlsParameters::new(config.host).map_err(|_| EmailError::InvalidConfig)?,
            ),
        };
        builder = builder.tls(tls);
        if let Some(auth) = config.auth {
            builder = match auth {
                Authentication::Password { user, password } => {
                    builder.credentials(Credentials::new(user, password))
                }
                Authentication::OAuth2 { user, access_token } => builder
                    .authentication(vec![Mechanism::Xoauth2])
                    .credentials(Credentials::new(user, access_token)),
            };
        }
        Ok(Self {
            connection: Mutex::new(Some(builder.build())),
        })
    }

    /// Check the relay and any credentials without submitting an email.
    pub async fn verify(&self) -> Result<(), EmailError> {
        self.verify_detailed().await.map_err(|error| error.code)
    }

    /// Check the relay and preserve the upstream numeric reply when it rejects the handshake.
    pub async fn verify_detailed(&self) -> Result<(), SmtpError> {
        let usable = self
            .connection()?
            .test_connection()
            .await
            .map_err(|error| classify(&error, EmailError::ConnectionFailed))?;
        if usable {
            Ok(())
        } else {
            Err(EmailError::ConnectionFailed.into())
        }
    }

    /// Send MIME mail and preserve the numeric status of a rejected SMTP command.
    pub async fn send_detailed(
        &self,
        message: Message,
        headers: &http::HeaderMap,
    ) -> Result<SendResult, SmtpError> {
        let transport = self.connection()?;
        let message_id = format!("<{}@molecule.local>", Uuid::new_v4());
        let mut encoded = mime_message(message, &message_id)?;
        apply_headers(&mut encoded, headers)?;
        let accepted = encoded
            .envelope()
            .to()
            .iter()
            .map(ToString::to_string)
            .collect();
        let result = transport
            .send(encoded)
            .await
            .map_err(|error| classify(&error, EmailError::SendFailed))?;
        let response = format!(
            "{} {}",
            result.code(),
            result.message().collect::<Vec<_>>().join(" ")
        );
        Ok(SendResult {
            accepted,
            rejected: Vec::new(),
            message_id: Some(message_id),
            response: Some(response),
        })
    }

    /// Close pooled sockets. Repeated disconnects are harmless.
    pub async fn disconnect(&self) {
        let transport = self
            .connection
            .lock()
            .expect("SMTP transport lock poisoned")
            .take();
        if let Some(transport) = transport {
            transport.shutdown().await;
        }
    }

    fn connection(&self) -> Result<AsyncSmtpTransport<Tokio1Executor>, EmailError> {
        self.connection
            .lock()
            .expect("SMTP transport lock poisoned")
            .clone()
            .ok_or(EmailError::Disconnected)
    }
}

impl EmailTransport for Smtp {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, http::HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: http::HeaderMap) -> SendFuture<'_> {
        Box::pin(async move {
            self.send_detailed(message, &headers)
                .await
                .map_err(|error| error.code)
        })
    }
}

fn classify(error: &lettre::transport::smtp::Error, fallback: EmailError) -> SmtpError {
    let response_code = error.status().map(u16::from);
    let code = if matches!(response_code, Some(530 | 535)) {
        EmailError::AuthFailed
    } else if error.is_transport_shutdown() {
        EmailError::Disconnected
    } else if error.is_timeout() {
        EmailError::Timeout
    } else if error.is_tls() {
        EmailError::TlsRequired
    } else if error.is_client() || error.is_response() {
        EmailError::ConnectionFailed
    } else {
        fallback
    };
    SmtpError {
        code,
        response_code,
    }
}

fn address(address: &Address) -> Result<Mailbox, EmailError> {
    match address {
        Address::Plain(value) => value.parse().map_err(|_| EmailError::InvalidMessage),
        Address::Named { name, address } => Ok(Mailbox::new(
            name.clone(),
            address.parse().map_err(|_| EmailError::InvalidMessage)?,
        )),
    }
}

pub(crate) fn mime_message(
    message: Message,
    message_id: &str,
) -> Result<lettre::Message, EmailError> {
    let mut builder = lettre::Message::builder()
        .from(address(&message.from)?)
        .subject(message.subject)
        .message_id(Some(message_id.to_owned()));
    for recipient in message.to.as_slice() {
        builder = builder.to(address(recipient)?);
    }
    if let Some(cc) = message.cc {
        for recipient in cc.as_slice() {
            builder = builder.cc(address(recipient)?);
        }
    }
    if let Some(bcc) = message.bcc {
        for recipient in bcc.as_slice() {
            builder = builder.bcc(address(recipient)?);
        }
    }
    if let Some(reply) = message.reply_to {
        builder = builder.reply_to(address(&reply)?);
    }
    let mut parts = MultiPart::mixed().build();
    match (message.text, message.html) {
        (Some(text), Some(html)) => {
            parts = parts.multipart(MultiPart::alternative_plain_html(text, html))
        }
        (Some(text), None) => parts = parts.singlepart(SinglePart::plain(text)),
        (None, Some(html)) => parts = parts.singlepart(SinglePart::html(html)),
        (None, None) => parts = parts.singlepart(SinglePart::plain(String::new())),
    }
    for attachment in message.attachments {
        parts = parts.singlepart(encode_attachment(attachment)?);
    }
    builder
        .multipart(parts)
        .map_err(|_| EmailError::InvalidMessage)
}

pub(crate) fn apply_headers(
    message: &mut lettre::Message,
    headers: &http::HeaderMap,
) -> Result<(), EmailError> {
    for (key, value) in headers {
        let name = key.as_str();
        if matches!(
            name,
            "from"
                | "to"
                | "cc"
                | "bcc"
                | "subject"
                | "sender"
                | "return-path"
                | "message-id"
                | "mime-version"
        ) || name.starts_with("content-")
        {
            return Err(EmailError::InvalidMessage);
        }
        let name = lettre::message::header::HeaderName::new_from_ascii(name.to_owned())
            .map_err(|_| EmailError::InvalidMessage)?;
        let value = value.to_str().map_err(|_| EmailError::InvalidMessage)?;
        message
            .headers_mut()
            .insert_raw(lettre::message::header::HeaderValue::new(
                name,
                value.to_owned(),
            ));
    }
    Ok(())
}

fn encode_attachment(attachment: EmailAttachment) -> Result<SinglePart, EmailError> {
    let media = ContentType::parse(
        attachment
            .content_type
            .as_deref()
            .unwrap_or("application/octet-stream"),
    )
    .map_err(|_| EmailError::InvalidMessage)?;
    let content = attachment_bytes(attachment.content, attachment.encoding.as_deref())?;
    let part = match attachment.cid {
        Some(cid) => Attachment::new_inline_with_name(cid, attachment.filename),
        None => Attachment::new(attachment.filename),
    };
    Ok(part.body(content, media))
}

pub(crate) fn attachment_bytes(
    content: Content,
    encoding: Option<&str>,
) -> Result<Vec<u8>, EmailError> {
    match (content, encoding) {
        (Content::Bytes(bytes), _) => Ok(bytes),
        (Content::Text(text), Some("base64")) => STANDARD
            .decode(text.trim())
            .map_err(|_| EmailError::InvalidMessage),
        (Content::Text(text), None | Some("utf8" | "utf-8")) => Ok(text.into_bytes()),
        (Content::Text(_), _) => Err(EmailError::InvalidMessage),
    }
}
