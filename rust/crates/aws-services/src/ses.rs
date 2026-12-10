use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{HeaderMap, Method};
use molecule_api::{
    email::{EmailError, EmailTransport, Message, SendFuture, SendResult},
    http::HttpError,
};
use molecule_api_email::render_mime_with_headers;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{AwsCredentials, AwsJson, Config, SigningCredentials};

pub struct Ses(AwsJson);

impl Ses {
    pub fn new(credentials: AwsCredentials, config: Config) -> Result<Self, HttpError> {
        Ok(Self(AwsJson::new("ses", credentials, config)?))
    }

    /// Resolve credentials through the AWS default chain on the first request.
    pub fn from_env() -> Result<Self, HttpError> {
        Ok(Self(AwsJson::with_credentials(
            "ses",
            SigningCredentials::DefaultChain(Box::default()),
            Config::from_env("AWS_SES_REGION", "AWS_SES_ENDPOINT"),
        )?))
    }

    /// Check regional SES access and account flags without sending an email.
    pub async fn account(&self) -> Result<SesAccount, HttpError> {
        self.0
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
                .0
                .rest(Method::POST, &["v2", "email", "outbound-emails"], encoded)
                .await
                .map_err(classify)?;
            if response.message_id.is_empty() {
                return Err(EmailError::SendFailed);
            }
            let message_id = if response.message_id.contains('@') {
                format!("<{}>", response.message_id)
            } else {
                let domain_prefix = match self.0.region.as_str() {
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
