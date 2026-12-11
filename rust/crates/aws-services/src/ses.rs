use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{HeaderMap, Method};
use molecule_api::{
    analytics::{BondFailure, BondFailures},
    email::{EmailError, EmailTransport, Message, SendFuture, SendResult},
    http::HttpError,
    secrets::{Definition, Definitions},
};
use molecule_api_email::render_mime_with_headers;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{AwsCredentials, AwsJson, Config, SigningCredentials};

/// Register AWS SES email secret definitions with the application secrets registry.
pub fn register_ses_definitions(definitions: &Definitions) {
    let mut access_key = Definition::required(
        "AWS_ACCESS_KEY_ID",
        "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
    );
    access_key.help_url = Some("https://console.aws.amazon.com/iam/".to_owned());
    access_key.example = Some("AKIA...".to_owned());

    let mut secret_key = Definition::required(
        "AWS_SECRET_ACCESS_KEY",
        "AWS secret access key — Shown once when creating the IAM access key — store it immediately.",
    );
    secret_key.help_url = Some("https://console.aws.amazon.com/iam/".to_owned());

    let mut region = Definition::required(
        "AWS_SES_REGION",
        "AWS SES region — The AWS region where SES is set up (and out of sandbox for production sending).",
    );
    region.example = Some("us-east-1".to_owned());

    definitions.register_many([access_key, secret_key, region]);
}

pub struct Ses {
    client: AwsJson,
    failures: Option<Arc<BondFailures>>,
}

impl Ses {
    pub fn new(credentials: AwsCredentials, config: Config) -> Result<Self, HttpError> {
        Ok(Self {
            client: AwsJson::new("ses", credentials, config)?,
            failures: None,
        })
    }

    /// Resolve credentials through the AWS default chain on the first request.
    pub fn from_env() -> Result<Self, HttpError> {
        Self::with_default_credentials(Config::from_env("AWS_SES_REGION", "AWS_SES_ENDPOINT"))
    }

    /// Resolve credentials through the AWS default chain while preserving explicit config.
    pub fn with_default_credentials(config: Config) -> Result<Self, HttpError> {
        Ok(Self {
            client: AwsJson::with_credentials(
                "ses",
                SigningCredentials::DefaultChain(Box::default()),
                config,
            )?,
            failures: None,
        })
    }

    pub fn with_failure_tracking(mut self, failures: Arc<BondFailures>) -> Self {
        self.failures = Some(failures);
        self
    }

    fn report_failure(&self, error: &HttpError) {
        let Some(failures) = &self.failures else {
            return;
        };
        if let HttpError::Rejected(status) = error {
            failures.track_http("emails-ses", "send", "SesHttp", *status);
        } else {
            failures.track(BondFailure {
                bond: "emails-ses",
                operation: "send",
                error_name: "SesError",
                message: None,
                detail: None,
            });
        }
    }

    /// Check regional SES access and account flags without sending an email.
    pub async fn account(&self) -> Result<SesAccount, HttpError> {
        self.client
            .rest(Method::GET, &["v2", "email", "account"], Vec::new())
            .await
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "PascalCase")]
pub struct SesAccount {
    pub sending_enabled: Option<bool>,
    pub production_access_enabled: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct SendRequest<'a> {
    from_email_address: &'a str,
    destination: Destination<'a>,
    content: MessageContent,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct Destination<'a> {
    to_addresses: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct MessageContent {
    raw: RawContent,
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct RawContent {
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SendResponse {
    message_id: String,
}

impl EmailTransport for Ses {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        self.send_mail_with_headers(message, HeaderMap::new())
    }

    fn send_mail_with_headers(&self, message: Message, headers: HeaderMap) -> SendFuture<'_> {
        Box::pin(async move {
            let client_id = format!("<{}@molecule.local>", Uuid::new_v4());
            let email = render_mime_with_headers(message, &client_id, &headers)?;
            let request = SendRequest {
                from_email_address: &email.from,
                destination: Destination {
                    to_addresses: &email.recipients,
                },
                content: MessageContent {
                    raw: RawContent {
                        data: STANDARD.encode(email.bytes),
                    },
                },
            };
            let encoded = serde_json::to_vec(&request).map_err(|_| EmailError::InvalidMessage)?;
            let response: SendResponse = self
                .client
                .rest(Method::POST, &["v2", "email", "outbound-emails"], encoded)
                .await
                .inspect_err(|error| self.report_failure(error))
                .map_err(classify)?;
            if response.message_id.is_empty() {
                return Err(EmailError::SendFailed);
            }
            let message_id = if response.message_id.contains('@') {
                format!("<{}>", response.message_id)
            } else {
                let domain_prefix = match self.client.region.as_str() {
                    "us-east-1" => "email",
                    region => region,
                };
                format!("<{}@{domain_prefix}.amazonses.com>", response.message_id)
            };
            Ok(SendResult {
                accepted: email.recipients,
                rejected: Vec::new(),
                message_id: Some(message_id),
                response: Some(response.message_id),
            })
        })
    }
}

fn classify(error: HttpError) -> EmailError {
    match error {
        HttpError::TimedOut => EmailError::Timeout,
        HttpError::Rejected(401 | 403) => EmailError::AuthFailed,
        HttpError::Unavailable => EmailError::ConnectionFailed,
        HttpError::InvalidConfiguration => EmailError::InvalidConfig,
        HttpError::InvalidRequest => EmailError::InvalidMessage,
        _ => EmailError::SendFailed,
    }
}
