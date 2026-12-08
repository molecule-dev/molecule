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
};

pub use mime::{MimeOverrides, parse_raw_mime};
pub use notification::{Notification, NotificationKind};
use signature::Verifier;
pub use signature::{PublisherPin, canonical_fields, signing_certificate_url};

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
        Self::new(
            PublisherPin {
                topic_arn: std::env::var("AWS_SES_INBOUND_TOPIC_ARN").ok(),
                account_id: std::env::var("AWS_SES_INBOUND_ACCOUNT_ID").ok(),
            },
            bonds,
        )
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
