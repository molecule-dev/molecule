//! Email capture and direct SMTP transport for Molecule APIs.

mod capture;
mod mailgun;
mod resend;
mod sendgrid;
mod sendmail;

pub use capture::Capture;
pub use mailgun::{Mailgun, MailgunOptions, register_mailgun_definitions};
pub use resend::{
    RESEND_DEFAULT_BASE_URL, Resend, ResendApiError, ResendAttachment, ResendClient, ResendError,
    ResendErrorBody, ResendOptions, ResendRequest, ResendResponse, register_resend_definitions,
};
pub use sendgrid::{SendGrid, SendGridOptions, register_sendgrid_definitions};
pub use sendmail::{Sendmail, SendmailConfig};
mod smtp;

pub use smtp::{Authentication, Security, Smtp, SmtpConfig, SmtpError};

async fn require_email_key(
    registry: &molecule_api::bond::Registry,
    name: &'static str,
) -> Result<molecule_api::secrets::SecretValue, molecule_api::email::EmailError> {
    use molecule_api::{
        email::EmailError,
        secrets::{self, ConfigNotConfigured, SecretError},
    };
    secrets::get_required(registry, name)
        .await
        .map_err(|error| match error {
            SecretError::Missing(_) => EmailError::ConfigNotConfigured(ConfigNotConfigured::new(
                name,
                Some("email sending"),
            )),
            _ => EmailError::InvalidConfig,
        })
}

/// Render the same MIME document and recipient envelope used by SMTP.
pub fn render_mime(
    message: molecule_api::email::Message,
    message_id: &str,
) -> Result<MimeEnvelope, molecule_api::email::EmailError> {
    render_mime_with_headers(message, message_id, &http::HeaderMap::new())
}

/// Render MIME with additional validated headers while retaining the SMTP envelope.
pub fn render_mime_with_headers(
    message: molecule_api::email::Message,
    message_id: &str,
    headers: &http::HeaderMap,
) -> Result<MimeEnvelope, molecule_api::email::EmailError> {
    let mut encoded = smtp::mime_message(message, message_id)?;
    smtp::apply_headers(&mut encoded, headers)?;
    let envelope = encoded.envelope();
    let from = envelope
        .from()
        .ok_or(molecule_api::email::EmailError::InvalidMessage)?;
    let from = encoded
        .headers()
        .get_raw("From")
        .map_or_else(|| from.to_string(), str::to_owned);
    Ok(MimeEnvelope {
        from,
        recipients: envelope.to().iter().map(ToString::to_string).collect(),
        bytes: encoded.formatted(),
    })
}

/// Validated SMTP envelope and RFC 5322 data for transports that accept raw mail.
pub struct MimeEnvelope {
    pub from: String,
    pub recipients: Vec<String>,
    pub bytes: Vec<u8>,
}
