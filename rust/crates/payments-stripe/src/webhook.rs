use std::time::Duration;

use hmac::{Hmac, Mac};
use molecule_api::payments::PaymentError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;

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
    if secret.is_empty() || signature.len() > 8192 || payload.len() > 2 * 1024 * 1024 {
        return Err(PaymentError::InvalidSignature);
    }
    let fields = signature
        .split(',')
        .filter_map(|field| field.trim().split_once('='));
    let mut timestamps = fields
        .clone()
        .filter_map(|(name, value)| (name == "t").then_some(value));
    let raw = timestamps.next().ok_or(PaymentError::InvalidSignature)?;
    let time = raw
        .parse::<i64>()
        .map_err(|_| PaymentError::InvalidSignature)?;
    if timestamps.next().is_some() {
        return Err(PaymentError::InvalidSignature);
    }
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret).map_err(|_| PaymentError::InvalidSignature)?;
    mac.update(raw.as_bytes());
    mac.update(b".");
    mac.update(payload);
    let verified = fields
        .filter_map(|(name, value)| (name == "v1" && value.len() == 64).then_some(value))
        .any(|value| {
            let mut decoded = [0; 32];
            hex::decode_to_slice(value, &mut decoded).is_ok()
                && mac.clone().verify_slice(&decoded).is_ok()
        });
    if !verified {
        return Err(PaymentError::InvalidSignature);
    }
    if now_unix.abs_diff(time) > tolerance.as_secs() {
        return Err(PaymentError::ExpiredSignature);
    }
    serde_json::from_slice(payload).map_err(|_| PaymentError::InvalidEvent)
}
