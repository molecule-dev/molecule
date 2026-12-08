use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use http::{Method, header};
use molecule_api::email::{
    EmailError, EmailTransport, Message, Recipients, SendFuture, SendResult,
};
use molecule_api::http::HttpError;
use molecule_api_http::ai_transport::secure_endpoint;
use molecule_api_http::{ServiceClient, body, json, send};
use reqwest::multipart::{Form, Part};
use serde_json::Value;
use url::Url;
use uuid::Uuid;

use crate::smtp::{apply_headers, mime_message};

pub struct MailgunOptions {
    pub base_url: String,
    pub domain: String,
    pub test_mode: bool,
    pub timeout: Duration,
}

impl MailgunOptions {
    pub fn new(domain: impl Into<String>) -> Self {
        Self {
            base_url: "https://api.mailgun.net".to_owned(),
            domain: domain.into(),
            test_mode: false,
            timeout: Duration::from_secs(30),
        }
    }
}

/// Mailgun MIME transport. Sandbox domains automatically use vendor-enforced test mode.
pub struct Mailgun {
    http: ServiceClient,
    domain: String,
    test_mode: bool,
}

impl Mailgun {
    pub fn new(key: &str, options: MailgunOptions) -> Result<Self, EmailError> {
        let endpoint = Url::parse(&options.base_url).map_err(|_| EmailError::InvalidConfig)?;
        if key.is_empty() || !secure_endpoint(&endpoint) || !valid_domain(&options.domain) {
            return Err(EmailError::InvalidConfig);
        }
        let credential = Some((
            header::AUTHORIZATION,
            format!("Basic {}", STANDARD.encode(format!("api:{key}"))),
        ));
        let http = ServiceClient::new(endpoint.as_str(), credential, options.timeout)
            .map_err(|_| EmailError::InvalidConfig)?;
        let lower = options.domain.to_ascii_lowercase();
        let test_mode =
            options.test_mode || lower.starts_with("sandbox") && lower.ends_with(".mailgun.org");
        Ok(Self {
            http,
            domain: options.domain,
            test_mode,
        })
    }

    pub fn from_env() -> Result<Self, EmailError> {
        let key = std::env::var("MAILGUN_API_KEY").map_err(|_| EmailError::InvalidConfig)?;
        let domain = std::env::var("MAILGUN_DOMAIN").map_err(|_| EmailError::InvalidConfig)?;
        let mut options = MailgunOptions::new(domain);
        options.test_mode = std::env::var("MAILGUN_TEST_MODE").is_ok_and(|value| value == "true");
        if let Ok(host) = std::env::var("MAILGUN_API_HOST") {
            options.base_url = if host.contains("://") {
                host
            } else {
                format!("https://{host}")
            };
        }
        if let Ok(timeout) = std::env::var("MAILGUN_TIMEOUT_MS")
            && let Ok(millis) = timeout.parse::<u64>()
            && millis > 0
        {
            options.timeout = Duration::from_millis(millis);
        }
        Self::new(&key, options)
    }

    /// Validate the installed credential and domain on the read-only Domains API.
    pub async fn verify_domain(&self) -> Result<(), EmailError> {
        let request = self
            .http
            .request(Method::GET, &["v4", "domains", &self.domain])
            .map_err(|_| EmailError::InvalidConfig)?;
        let response = send(request).await.map_err(transport_error)?;
        if !response.status().is_success() {
            return Err(status_error(response.status().as_u16()));
        }
        let data = json::<Value>(response)
            .await
            .map_err(|_| EmailError::SendFailed)?;
        if data["domain"]["name"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(&self.domain))
        {
            Ok(())
        } else {
            Err(EmailError::SendFailed)
        }
    }
}

impl EmailTransport for Mailgun {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, http::HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: http::HeaderMap) -> SendFuture<'_> {
        Box::pin(async move {
            if message.subject.contains(['\r', '\n']) || message.to.as_slice().is_empty() {
                return Err(EmailError::InvalidMessage);
            }
            let recipients = [Some(&message.to), message.cc.as_ref(), message.bcc.as_ref()]
                .into_iter()
                .flatten()
                .flat_map(Recipients::as_slice)
                .map(|address| address.as_str().to_owned())
                .collect::<Vec<_>>();
            let id = format!("<{}@{}>", Uuid::new_v4(), self.domain);
            let mut encoded = mime_message(message, &id)?;
            apply_headers(&mut encoded, &headers)?;
            let encoded = encoded.formatted();
            let part = Part::bytes(encoded)
                .file_name("molecule.eml")
                .mime_str("message/rfc822")
                .map_err(|_| EmailError::InvalidMessage)?;
            let mut form = Form::new().part("message", part);
            for recipient in &recipients {
                form = form.text("to", recipient.clone());
            }
            if self.test_mode {
                form = form.text("o:testmode", "yes");
            }
            let request = self
                .http
                .request(Method::POST, &["v3", &self.domain, "messages.mime"])
                .map_err(|_| EmailError::InvalidConfig)?;
            let response = send(request.multipart(form))
                .await
                .map_err(transport_error)?;
            let status = response.status();
            if !status.is_success() {
                if self.test_mode
                    && status.as_u16() == 403
                    && body(response).await.is_ok_and(|body| {
                        String::from_utf8_lossy(&body)
                            .to_ascii_lowercase()
                            .contains("sandbox")
                    })
                {
                    return Ok(SendResult {
                        accepted: recipients,
                        rejected: Vec::new(),
                        message_id: Some(format!("<sandbox-{}@{}>", Uuid::new_v4(), self.domain)),
                        response: Some("sandbox-test-mode".to_owned()),
                    });
                }
                return Err(status_error(status.as_u16()));
            }
            let result = json::<Value>(response)
                .await
                .map_err(|_| EmailError::SendFailed)?;
            Ok(SendResult {
                accepted: recipients,
                rejected: Vec::new(),
                message_id: result["id"].as_str().map(str::to_owned),
                response: result["message"].as_str().map(str::to_owned),
            })
        })
    }
}

fn valid_domain(domain: &str) -> bool {
    domain.len() <= 253
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn status_error(status: u16) -> EmailError {
    if matches!(status, 401 | 403) {
        EmailError::AuthFailed
    } else {
        EmailError::SendFailed
    }
}

fn transport_error(error: HttpError) -> EmailError {
    match error {
        HttpError::TimedOut => EmailError::Timeout,
        _ => EmailError::ConnectionFailed,
    }
}
