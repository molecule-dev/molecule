//! Verify AWS SNS receipts and normalize SES inbound email.

mod mime;
mod notification;
mod signature;

use std::sync::Arc;

use async_trait::async_trait;
use http::HeaderMap;
use molecule_api::{
    bond::Registry,
    email_inbound::{
        InboundEmail, InboundEmailProvider, Payload, Reply, ReplyResult, Result,
        dispatch_bonded_reply,
    },
    secrets::{Definition, Definitions},
};

pub use mime::{MimeOverrides, parse_raw_mime};
pub use notification::{Notification, NotificationKind, split_references, unwrap_message_id};
use signature::Verifier;
pub use signature::{PublisherPin, canonical_fields, signing_certificate_url};

/// Register the AWS SES inbound-email secret definitions with the application secrets registry.
pub fn register_secrets(definitions: &Definitions) {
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

    let mut topic_arn = Definition::required(
        "AWS_SES_INBOUND_TOPIC_ARN",
        "SES inbound SNS topic ARN — ARN of the SNS topic your SES receipt rule publishes inbound mail to. One of this or AWS_SES_INBOUND_ACCOUNT_ID must be set; inbound webhook verification fails closed without an origin pin.",
    );
    topic_arn.required = false;
    topic_arn.help_url = Some("https://console.aws.amazon.com/ses/".to_owned());
    topic_arn.example = Some("arn:aws:sns:us-east-1:123456789012:ses-inbound".to_owned());

    let mut account_id = Definition::required(
        "AWS_SES_INBOUND_ACCOUNT_ID",
        "SES inbound AWS account id — Your 12-digit AWS account id; SNS notifications published by any other AWS account are rejected. One of this or AWS_SES_INBOUND_TOPIC_ARN must be set; inbound webhook verification fails closed without an origin pin.",
    );
    account_id.required = false;
    account_id.help_url = Some("https://console.aws.amazon.com/iam/".to_owned());
    account_id.example = Some("123456789012".to_owned());

    definitions.register_many([access_key, secret_key, region, topic_arn, account_id]);
}

pub struct SesInbound {
    verifier: Verifier,
    bonds: Arc<Registry>,
}

impl SesInbound {
    pub fn new(pin: PublisherPin, bonds: Arc<Registry>) -> Result<Self> {
        Ok(Self {
            verifier: Verifier::new(pin)?,
            bonds,
        })
    }

    pub fn from_environment(bonds: Arc<Registry>) -> Result<Self> {
        let non_empty = |name| {
            std::env::var(name)
                .ok()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty())
        };
        Self::new(
            PublisherPin {
                topic_arn: non_empty("AWS_SES_INBOUND_TOPIC_ARN"),
                account_id: non_empty("AWS_SES_INBOUND_ACCOUNT_ID"),
            },
            bonds,
        )
    }

    /// Evict cached SNS signing certificates (primarily for tests or rotation).
    pub fn clear_certificate_cache(&self) {
        self.verifier.clear_certificate_cache();
    }
}

#[async_trait]
impl InboundEmailProvider for SesInbound {
    async fn parse_webhook(&self, _: &HeaderMap, body: Payload<'_>) -> Result<InboundEmail> {
        Notification::parse(body)?.email()
    }

    async fn verify_signature(&self, _: &HeaderMap, body: &[u8]) -> Result<bool> {
        let Ok(payload) = Notification::parse(Payload::Raw(body)) else {
            return Ok(false);
        };
        self.verifier.verify(&payload).await
    }

    fn supports_reply(&self) -> bool {
        true
    }

    async fn reply_to(&self, original: &InboundEmail, reply: Reply) -> Result<ReplyResult> {
        dispatch_bonded_reply(&self.bonds, original, reply).await
    }
}
