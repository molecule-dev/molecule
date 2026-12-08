use std::time::Duration;

use molecule_api::payments::{PaymentError, verify_stripe_signature};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A parsed Stripe event whose raw body passed signature verification.
#[derive(Debug, Deserialize, Serialize)]
pub struct WebhookEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub data: WebhookData,
}

/// The object carried by a Stripe event.
#[derive(Debug, Deserialize, Serialize)]
pub struct WebhookData {
    pub object: Value,
}

/// Verify an unmodified body against Stripe's timestamp and any valid v1 signature.
/// The timestamp and the local clock must be within the configured tolerance.
pub fn verify_webhook(
    secret: &[u8],
    payload: &[u8],
    signature: &str,
    now_unix: i64,
    tolerance: Duration,
) -> Result<WebhookEvent, PaymentError> {
    verify_stripe_signature(secret, payload, signature, now_unix, tolerance)?;
    serde_json::from_slice(payload).map_err(|_| PaymentError::InvalidEvent)
}
