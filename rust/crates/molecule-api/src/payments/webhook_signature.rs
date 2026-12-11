use std::time::Duration;

use hmac::{Hmac, Mac};
use sha2::Sha256;

use super::PaymentError;

const MAX_SIGNATURE_BYTES: usize = 8192;
const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;

fn authenticator(
    secret: &[u8],
    timestamp: &str,
    payload: &[u8],
) -> Result<Hmac<Sha256>, PaymentError> {
    if secret.is_empty() || payload.is_empty() || payload.len() > MAX_PAYLOAD_BYTES {
        return Err(PaymentError::InvalidSignature);
    }
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret).map_err(|_| PaymentError::InvalidSignature)?;
    mac.update(timestamp.as_bytes());
    mac.update(b".");
    mac.update(payload);
    Ok(mac)
}

/// Sign an exact payload using the Stripe-compatible timestamp and HMAC format.
pub fn sign_stripe_signature(
    secret: &[u8],
    payload: &[u8],
    timestamp: i64,
) -> Result<String, PaymentError> {
    let timestamp = timestamp.to_string();
    let mac = authenticator(secret, &timestamp, payload)?;
    Ok(format!(
        "t={timestamp},v1={}",
        hex::encode(mac.finalize().into_bytes())
    ))
}

/// Verify the unmodified payload and reject signatures outside the clock window.
pub fn verify_stripe_signature(
    secret: &[u8],
    payload: &[u8],
    signature: &str,
    now_unix: i64,
    tolerance: Duration,
) -> Result<(), PaymentError> {
    if signature.len() > MAX_SIGNATURE_BYTES {
        return Err(PaymentError::InvalidSignature);
    }
    let fields = signature
        .split(',')
        .filter_map(|field| field.trim().split_once('='))
        .map(|(name, value)| (name.trim(), value.trim()));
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
    let mac = authenticator(secret, raw, payload)?;
    let verified = fields
        .filter_map(|(name, value)| {
            (name == "v1"
                && value.len() == 64
                && value
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
            .then_some(value)
        })
        .any(|value| {
            let mut decoded = [0; 32];
            hex::decode_to_slice(value, &mut decoded).is_ok()
                && mac.clone().verify_slice(&decoded).is_ok()
        });
    if !verified {
        return Err(PaymentError::InvalidSignature);
    }
    if !tolerance.is_zero() && now_unix.abs_diff(time) > tolerance.as_secs() {
        return Err(PaymentError::ExpiredSignature);
    }
    Ok(())
}
