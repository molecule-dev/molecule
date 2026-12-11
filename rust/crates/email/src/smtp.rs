use std::fmt;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use lettre::message::{
    Attachment, Mailbox, MessageBuilder, MultiPart, SinglePart, header::ContentType,
};
use lettre::transport::smtp::{
    authentication::{Credentials, DEFAULT_MECHANISMS, Mechanism},
    client::{AsyncSmtpConnection, Tls, TlsParameters},
    commands::{Data, Mail, Rcpt},
    extension::{ClientId, Extension, MailBodyParameter, MailParameter},
    response::Response,
};
use lettre::{AsyncSmtpTransport, AsyncTransport, Tokio1Executor};
use molecule_api::email::{
    Address, Attachment as EmailAttachment, Content, EmailError, EmailTransport, Message,
    SendFuture, SendResult,
};
use molecule_api::secrets::SecretValue;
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
    relay: Relay,
    reply_redactions: Vec<SecretValue>,
}

struct Relay {
    host: String,
    port: u16,
    timeout: Duration,
    tls: Tls,
    auth: Option<(Credentials, &'static [Mechanism])>,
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
                TlsParameters::new(config.host.clone()).map_err(|_| EmailError::InvalidConfig)?,
            ),
            Security::ImplicitTls => Tls::Wrapper(
                TlsParameters::new(config.host.clone()).map_err(|_| EmailError::InvalidConfig)?,
            ),
        };
        builder = builder.tls(tls.clone());
        let reply_redactions = config
            .auth
            .as_ref()
            .map(Authentication::reply_redactions)
            .unwrap_or_default();
        let auth = config.auth.map(|auth| match auth {
            Authentication::Password { user, password } => {
                (Credentials::new(user, password), DEFAULT_MECHANISMS)
            }
            Authentication::OAuth2 { user, access_token } => (
                Credentials::new(user, access_token),
                &[Mechanism::Xoauth2][..],
            ),
        });
        if let Some((credentials, mechanisms)) = &auth {
            builder = builder
                .credentials(credentials.clone())
                .authentication(mechanisms.to_vec());
        }
        Ok(Self {
            connection: Mutex::new(Some(builder.build())),
            relay: Relay {
                host: config.host,
                port: config.port,
                timeout: config.timeout,
                tls,
                auth,
            },
            reply_redactions,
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
        let (result, accepted, rejected) = if encoded.envelope().to().len() > 1 {
            tokio::time::timeout(self.relay.timeout, self.relay.send_recipients(&encoded))
                .await
                .map_err(|_| EmailError::Timeout)??
        } else {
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
            (result, accepted, Vec::new())
        };
        let response = format!(
            "{} {}",
            result.code(),
            result.message().collect::<Vec<_>>().join(" ")
        );
        Ok(SendResult {
            accepted,
            rejected,
            message_id: Some(message_id),
            response: Some(redact_reply(response, &self.reply_redactions)),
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

impl Relay {
    async fn connect(&self) -> Result<AsyncSmtpConnection, SmtpError> {
        let hello = ClientId::default();
        let wrapped = match &self.tls {
            Tls::Wrapper(parameters) => Some(parameters.clone()),
            _ => None,
        };
        let mut connection = AsyncSmtpConnection::connect_tokio1(
            (self.host.as_str(), self.port),
            Some(self.timeout),
            &hello,
            wrapped,
            None,
        )
        .await
        .map_err(|error| classify(&error, EmailError::ConnectionFailed))?;
        if let Tls::Required(parameters) = &self.tls {
            if !connection.can_starttls() {
                return Err(EmailError::TlsRequired.into());
            }
            connection
                .starttls(parameters.clone(), &hello)
                .await
                .map_err(|error| classify(&error, EmailError::TlsRequired))?;
        }
        if let Some((credentials, mechanisms)) = &self.auth {
            connection
                .auth(mechanisms, credentials)
                .await
                .map_err(|error| classify(&error, EmailError::AuthFailed))?;
        }
        Ok(connection)
    }

    async fn send_recipients(
        &self,
        message: &lettre::Message,
    ) -> Result<(Response, Vec<String>, Vec<String>), SmtpError> {
        let mut connection = self.connect().await?;
        let envelope = message.envelope();
        let bytes = message.formatted();
        let mut parameters = Vec::new();
        if envelope
            .from()
            .into_iter()
            .chain(envelope.to())
            .any(|address| !address.to_string().is_ascii())
        {
            if !connection
                .server_info()
                .supports_feature(Extension::SmtpUtfEight)
            {
                return Err(EmailError::InvalidMessage.into());
            }
            parameters.push(MailParameter::SmtpUtfEight);
        }
        if !bytes.is_ascii() {
            if !connection
                .server_info()
                .supports_feature(Extension::EightBitMime)
            {
                return Err(EmailError::InvalidMessage.into());
            }
            parameters.push(MailParameter::Body(MailBodyParameter::EightBitMime));
        }
        let failed = |error| classify(&error, EmailError::SendFailed);
        let sender = connection
            .command(Mail::new(envelope.from().cloned(), parameters))
            .await
            .map_err(failed)?;
        if !matches!(u16::from(sender.code()), 200..=299) {
            return Err(unexpected_reply(&sender));
        }
        let mut accepted = Vec::new();
        let mut rejected = Vec::new();
        let mut last_rejection = None;
        for recipient in envelope.to() {
            match connection
                .command(Rcpt::new(recipient.clone(), Vec::new()))
                .await
            {
                Ok(reply) if matches!(u16::from(reply.code()), 200..=299) => {
                    accepted.push(recipient.to_string());
                }
                Ok(reply) => return Err(unexpected_reply(&reply)),
                Err(error) => {
                    let failure = failed(error);
                    match failure.response_code {
                        Some(421 | 503 | 530 | 535) | None => return Err(failure),
                        Some(code) => {
                            rejected.push(recipient.to_string());
                            last_rejection = Some(code);
                        }
                    }
                }
            }
        }
        if accepted.is_empty() {
            return Err(SmtpError {
                code: EmailError::SendFailed,
                response_code: last_rejection,
            });
        }
        let data = connection.command(Data).await.map_err(failed)?;
        if !data.has_code(354) {
            return Err(unexpected_reply(&data));
        }
        let response = connection.message(&bytes).await.map_err(failed)?;
        if !matches!(u16::from(response.code()), 200..=299) {
            return Err(unexpected_reply(&response));
        }
        Ok((response, accepted, rejected))
    }
}

fn unexpected_reply(reply: &Response) -> SmtpError {
    SmtpError {
        code: EmailError::SendFailed,
        response_code: Some(u16::from(reply.code())),
    }
}

impl Authentication {
    fn reply_redactions(&self) -> Vec<SecretValue> {
        let (user, credential) = match self {
            Self::Password { user, password } => (user, password),
            Self::OAuth2 { user, access_token } => (user, access_token),
        };
        if credential.is_empty() {
            return Vec::new();
        }
        let mut values = [
            SecretValue::new(credential),
            SecretValue::new(STANDARD.encode(credential)),
            SecretValue::new(STANDARD.encode(format!("\0{user}\0{credential}"))),
            SecretValue::new(
                STANDARD.encode(format!("user={user}\x01auth=Bearer {credential}\x01\x01")),
            ),
        ];
        values.sort_by_key(|value| std::cmp::Reverse(value.expose().len()));
        values.into()
    }
}

fn redact_reply(mut reply: String, secrets: &[SecretValue]) -> String {
    let marker = if secrets
        .iter()
        .any(|secret| "[REDACTED]".contains(secret.expose()))
    {
        ""
    } else {
        "[REDACTED]"
    };
    for secret in secrets {
        reply = reply.replace(secret.expose(), marker);
    }
    // Removing or replacing one credential can join text into another credential.
    if secrets.iter().any(|secret| reply.contains(secret.expose())) {
        String::new()
    } else {
        reply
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
    build_body(builder, message.text, message.html, message.attachments)
}

fn build_body(
    builder: MessageBuilder,
    text: Option<String>,
    html: Option<String>,
    mut attachments: Vec<EmailAttachment>,
) -> Result<lettre::Message, EmailError> {
    let text = text.filter(|body| !body.is_empty());
    let html = html.filter(|body| !body.is_empty());
    if text.is_none()
        && html.is_none()
        && attachments.len() == 1
        && let Some(attachment) = attachments.pop()
    {
        return builder
            .singlepart(encode_attachment(attachment)?)
            .map_err(|_| EmailError::InvalidMessage);
    }
    let mut parts = match (text, html) {
        (Some(text), Some(html)) => {
            let alternative = MultiPart::alternative_plain_html(text, html);
            if attachments.is_empty() {
                return builder
                    .multipart(alternative)
                    .map_err(|_| EmailError::InvalidMessage);
            }
            MultiPart::mixed().multipart(alternative)
        }
        (text, html) => {
            let body = text
                .map(SinglePart::plain)
                .or_else(|| html.map(SinglePart::html));
            if attachments.is_empty() {
                return builder
                    .singlepart(body.unwrap_or_else(|| SinglePart::plain(String::new())))
                    .map_err(|_| EmailError::InvalidMessage);
            }
            body.into_iter()
                .fold(MultiPart::mixed().build(), MultiPart::singlepart)
        }
    };
    for attachment in attachments {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smtp_successful_reply_redacts_raw_and_encoded_credentials() {
        let password = "rust-public-smtp-fixture";
        let user = "rust-user@example.test";
        let plain = STANDARD.encode(format!("\0{user}\0{password}"));
        let bearer = STANDARD.encode(format!("user={user}\x01auth=Bearer {password}\x01\x01"));
        let encoded = STANDARD.encode(password);
        for auth in [
            Authentication::Password {
                user: user.into(),
                password: password.into(),
            },
            Authentication::OAuth2 {
                user: user.into(),
                access_token: password.into(),
            },
        ] {
            let sent = format!("250 queued {plain} {bearer} {encoded} {password}");
            let sanitized = redact_reply(sent, &auth.reply_redactions());
            assert_eq!(
                sanitized,
                "250 queued [REDACTED] [REDACTED] [REDACTED] [REDACTED]"
            );
        }
        let overlap = [SecretValue::new("ABCD"), SecretValue::new("RED")];
        assert!(redact_reply("ABREDCD".into(), &overlap).is_empty());
        assert_eq!(redact_reply("250 queued".into(), &[]), "250 queued");
    }
}
