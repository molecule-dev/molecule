use std::time::Duration;

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http::{HeaderMap, header};
use molecule_api::{
    middleware::body::MAX_JSON_BYTES,
    payments::{NotificationEntitlement, PaymentError, PaymentNotification, SubscriptionStatus},
    secrets::ConfigNotConfigured,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::subscriber::stamp;

/// HTTP header carrying RevenueCat's `t=<unix>,v1=<hex>` webhook signature.
pub const REVENUECAT_SIGNATURE_HEADER: &str = "x-revenuecat-webhook-signature";
/// Default signature timestamp tolerance in seconds (5 minutes).
pub const DEFAULT_SIGNATURE_TOLERANCE_SECONDS: u64 = 300;

/// Parsed `t=` and `v1=` fields from `X-RevenueCat-Webhook-Signature`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SignatureParts {
    pub timestamp: i64,
    pub signature: String,
}

/// Parse a `t=<seconds>,v1=<hex>` RevenueCat signature header.
pub fn parse_signature_header(header_value: &str) -> Result<SignatureParts, PaymentError> {
    let mut timestamp = None;
    let mut signature = None;
    for segment in header_value.split(',') {
        let Some((key, value)) = segment.split_once('=') else {
            continue;
        };
        let slot = match key.trim() {
            "t" => &mut timestamp,
            "v1" => &mut signature,
            _ => continue,
        };
        if slot.replace(value.trim()).is_some() {
            return Err(PaymentError::InvalidSignature);
        }
    }
    let (Some(timestamp), Some(signature)) = (timestamp, signature) else {
        return Err(PaymentError::InvalidSignature);
    };
    let timestamp = timestamp
        .parse::<i64>()
        .map_err(|_| PaymentError::InvalidSignature)?;
    Ok(SignatureParts {
        timestamp,
        signature: signature.to_owned(),
    })
}

/// Constant-time check for a configured RevenueCat `Authorization` header value.
pub fn verify_webhook_authorization(supplied: &str, expected: &str) -> bool {
    if expected.is_empty() || supplied.is_empty() {
        return false;
    }
    let expected_digest = Sha256::digest(expected.as_bytes());
    let supplied_digest = Sha256::digest(supplied.as_bytes());
    bool::from(expected_digest.as_slice().ct_eq(supplied_digest.as_slice()))
}

/// Verify an `X-RevenueCat-Webhook-Signature` HMAC-SHA256 header against raw request bytes.
pub fn verify_webhook_signature(
    header_value: &str,
    secret: &[u8],
    raw: &[u8],
    now: DateTime<Utc>,
    tolerance: Duration,
) -> Result<(), PaymentError> {
    check_signature(header_value, secret, raw, now.timestamp_millis(), tolerance)
}

/// Map a RevenueCat webhook event type and optional `cancel_reason` to Molecule's normalized event name.
pub fn map_event_type(event_type: &str, cancel_reason: Option<&str>) -> String {
    match event_type {
        "INITIAL_PURCHASE" | "NON_RENEWING_PURCHASE" => "created".into(),
        "RENEWAL"
        | "UNCANCELLATION"
        | "PRODUCT_CHANGE"
        | "SUBSCRIPTION_EXTENDED"
        | "REFUND_REVERSED"
        | "TEMPORARY_ENTITLEMENT_GRANT" => "renewed".into(),
        "EXPIRATION" => "expired".into(),
        "SUBSCRIPTION_PAUSED" => "paused".into(),
        "CANCELLATION" if cancel_reason == Some("CUSTOMER_SUPPORT") => "refund".into(),
        "CANCELLATION" => "unsubscribed".into(),
        "TEST" => "test".into(),
        kind => kind.to_ascii_lowercase(),
    }
}

/// Map a RevenueCat webhook event to Molecule's normalized `SubscriptionStatus`.
pub fn map_event_status(
    event_type: &str,
    cancel_reason: Option<&str>,
    expiration_at_ms: Option<i64>,
    period_type: Option<&str>,
    now_ms: i64,
) -> SubscriptionStatus {
    match event_type {
        "CANCELLATION" if cancel_reason == Some("CUSTOMER_SUPPORT") => SubscriptionStatus::Canceled,
        "EXPIRATION" => SubscriptionStatus::Expired,
        "SUBSCRIPTION_PAUSED" => SubscriptionStatus::Paused,
        "BILLING_ISSUE" => SubscriptionStatus::PastDue,
        _ if expiration_at_ms.is_some_and(|expiry| expiry <= now_ms) => SubscriptionStatus::Expired,
        _ if period_type.is_some_and(|period| period.eq_ignore_ascii_case("TRIAL")) => {
            SubscriptionStatus::Trialing
        }
        _ => SubscriptionStatus::Active,
    }
}

/// Parse an already-authenticated RevenueCat webhook JSON body into a normalized `Notification`.
pub fn parse_webhook_event(
    raw: &[u8],
    now: DateTime<Utc>,
    allow_sandbox: bool,
) -> Result<Option<Notification>, PaymentError> {
    if raw.len() > MAX_JSON_BYTES {
        return Err(PaymentError::InvalidEvent);
    }
    let envelope: Envelope = serde_json::from_slice(raw).map_err(|_| PaymentError::InvalidEvent)?;
    let event = envelope.event.ok_or(PaymentError::InvalidEvent)?;
    normalize_event(event, now.timestamp_millis(), allow_sandbox)
}

pub struct WebhookAuthentication {
    authorization: Option<[u8; 32]>,
    signing_secret: Option<Vec<u8>>,
    tolerance: Duration,
    allow_sandbox: bool,
}

impl WebhookAuthentication {
    pub fn new(
        authorization: Option<&str>,
        signing_secret: Option<&[u8]>,
        tolerance: Duration,
        allow_sandbox: bool,
    ) -> Self {
        Self {
            authorization: authorization
                .filter(|secret| !secret.is_empty())
                .map(|secret| Sha256::digest(secret.as_bytes()).into()),
            signing_secret: signing_secret
                .filter(|secret| !secret.is_empty())
                .map(<[u8]>::to_vec),
            tolerance,
            allow_sandbox,
        }
    }

    pub fn from_env() -> Self {
        let tolerance = parse_tolerance_seconds(
            std::env::var("REVENUECAT_WEBHOOK_TOLERANCE_SECONDS")
                .ok()
                .as_deref(),
        );
        Self::new(
            std::env::var("REVENUECAT_WEBHOOK_AUTHORIZATION")
                .ok()
                .as_deref(),
            std::env::var("REVENUECAT_WEBHOOK_SIGNING_SECRET")
                .ok()
                .as_deref()
                .map(str::as_bytes),
            Duration::from_secs(tolerance),
            std::env::var("REVENUECAT_ALLOW_SANDBOX").as_deref() == Ok("true"),
        )
    }

    pub fn is_configured(&self) -> bool {
        self.authorization.is_some() || self.signing_secret.is_some()
    }

    fn authenticate(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
        now: DateTime<Utc>,
    ) -> Result<(), PaymentError> {
        if !self.is_configured() {
            return Err(PaymentError::NotConfigured(ConfigNotConfigured::new(
                "REVENUECAT_WEBHOOK_SIGNING_SECRET",
                Some("RevenueCat webhook authentication"),
            )));
        }
        if raw.len() > MAX_JSON_BYTES {
            return Err(PaymentError::InvalidEvent);
        }
        if let Some(expected) = &self.authorization {
            let supplied = headers
                .get(header::AUTHORIZATION)
                .ok_or(PaymentError::InvalidSignature)?;
            let digest = Sha256::digest(supplied.as_bytes());
            if !bool::from(expected.as_slice().ct_eq(digest.as_slice())) {
                return Err(PaymentError::InvalidSignature);
            }
        }
        if let Some(secret) = &self.signing_secret {
            let signature = headers
                .get(REVENUECAT_SIGNATURE_HEADER)
                .and_then(|value| value.to_str().ok())
                .ok_or(PaymentError::InvalidSignature)?;
            check_signature(
                signature,
                secret,
                raw,
                now.timestamp_millis(),
                self.tolerance,
            )?;
        }
        Ok(())
    }

    pub fn verify(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
        now: DateTime<Utc>,
    ) -> Result<Option<Notification>, PaymentError> {
        self.authenticate(headers, raw, now)?;
        let envelope: Envelope =
            serde_json::from_slice(raw).map_err(|_| PaymentError::InvalidEvent)?;
        let event = envelope.event.ok_or(PaymentError::InvalidEvent)?;
        normalize_event(event, now.timestamp_millis(), self.allow_sandbox)
    }

    pub(crate) fn verify_payment_notification(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
        now: DateTime<Utc>,
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        self.authenticate(headers, raw, now)?;
        let envelope: Envelope =
            serde_json::from_slice(raw).map_err(|_| PaymentError::InvalidEvent)?;
        let event = envelope.event.ok_or(PaymentError::InvalidEvent)?;
        if event.kind.is_empty() {
            return Err(PaymentError::InvalidEvent);
        }
        if event.kind == "TEST" {
            return Ok(None);
        }
        if !self.allow_sandbox
            && event
                .environment
                .as_deref()
                .is_some_and(|env| env.eq_ignore_ascii_case("SANDBOX"))
        {
            return Ok(None);
        }
        let event_id = event
            .id
            .clone()
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| hex::encode(Sha256::digest(raw)));
        let created_at = event
            .event_timestamp_ms
            .or(event.purchased_at_ms)
            .unwrap_or_else(|| now.timestamp_millis());
        let transaction_id = event
            .transaction_id
            .clone()
            .or_else(|| event.original_transaction_id.clone())
            .unwrap_or_default();
        let customer_id = event
            .original_app_user_id
            .clone()
            .or_else(|| event.app_user_id.clone());
        let Some(normalized) = normalize_event(event, now.timestamp_millis(), self.allow_sandbox)?
        else {
            return Ok(None);
        };
        let entitlement = match (normalized.kind.as_str(), normalized.subscription) {
            ("created" | "renewed", Some(sub)) => NotificationEntitlement::Renew {
                product_id: sub.product_id,
                price_id: sub.price_id,
                expires_at: sub.expires_at,
                auto_renews: Some(sub.auto_renews),
            },
            ("unsubscribed", Some(sub)) if sub.is_active => NotificationEntitlement::Renew {
                product_id: sub.product_id,
                price_id: sub.price_id,
                expires_at: sub.expires_at,
                auto_renews: Some(false),
            },
            ("expired" | "refund", _) => NotificationEntitlement::Revoke,
            _ => NotificationEntitlement::Observe,
        };
        Ok(Some(PaymentNotification {
            id: event_id,
            created_at,
            event_type: normalized.kind,
            transaction_id,
            customer_id,
            recurring_receipt: None,
            entitlement,
        }))
    }
}

pub(crate) fn parse_tolerance_seconds(raw: Option<&str>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|&seconds| seconds > 0)
        .unwrap_or(DEFAULT_SIGNATURE_TOLERANCE_SECONDS)
}

fn normalize_event(
    event: Event,
    now: i64,
    allow_sandbox: bool,
) -> Result<Option<Notification>, PaymentError> {
    if event.kind.is_empty() {
        return Err(PaymentError::InvalidEvent);
    }
    if event.kind == "TEST" {
        return Ok(Some(Notification {
            kind: "test".into(),
            subscription: None,
        }));
    }
    if !allow_sandbox
        && event
            .environment
            .as_deref()
            .is_some_and(|env| env.eq_ignore_ascii_case("SANDBOX"))
    {
        return Ok(None);
    }
    let notification = map_event_type(&event.kind, event.cancel_reason.as_deref());
    let subscription = if matches!(
        event.kind.as_str(),
        "TRANSFER"
            | "INVOICE_ISSUANCE"
            | "SUBSCRIBER_ALIAS"
            | "EXPERIMENT_ENROLLMENT"
            | "VIRTUAL_CURRENCY_TRANSACTION"
    ) {
        None
    } else {
        let status = map_event_status(
            &event.kind,
            event.cancel_reason.as_deref(),
            event.expiration_at_ms,
            event.period_type.as_deref(),
            now,
        );
        let auto_renews = !matches!(
            event.kind.as_str(),
            "NON_RENEWING_PURCHASE"
                | "CANCELLATION"
                | "EXPIRATION"
                | "SUBSCRIPTION_PAUSED"
                | "BILLING_ISSUE"
                | "TEMPORARY_ENTITLEMENT_GRANT"
        );
        let expires_at = event
            .expiration_at_ms
            .map(|ms| {
                DateTime::from_timestamp_millis(ms)
                    .map(stamp)
                    .ok_or(PaymentError::InvalidEvent)
            })
            .transpose()?;
        Some(NotificationSubscription {
            customer_id: event.original_app_user_id.or(event.app_user_id),
            product_id: event.product_id,
            price_id: event.entitlement_ids.unwrap_or_default().into_iter().next(),
            expires_at,
            auto_renews,
            status,
            is_active: status.is_active(),
        })
    };
    Ok(Some(Notification {
        kind: notification,
        subscription,
    }))
}

fn check_signature(
    header: &str,
    secret: &[u8],
    raw: &[u8],
    now: i64,
    tolerance: Duration,
) -> Result<(), PaymentError> {
    let mut timestamp = None;
    let mut signature = None;
    for segment in header.split(',') {
        let Some((key, value)) = segment.split_once('=') else {
            continue;
        };
        let slot = match key.trim() {
            "t" => &mut timestamp,
            "v1" => &mut signature,
            _ => continue,
        };
        if slot.replace(value.trim()).is_some() {
            return Err(PaymentError::InvalidSignature);
        }
    }
    let (Some(timestamp), Some(signature)) = (timestamp, signature) else {
        return Err(PaymentError::InvalidSignature);
    };
    let mut digest = [0_u8; 32];
    hex::decode_to_slice(signature, &mut digest).map_err(|_| PaymentError::InvalidSignature)?;
    let mut signer =
        Hmac::<Sha256>::new_from_slice(secret).map_err(|_| PaymentError::InvalidSignature)?;
    signer.update(timestamp.as_bytes());
    signer.update(b".");
    signer.update(raw);
    signer
        .verify_slice(&digest)
        .map_err(|_| PaymentError::InvalidSignature)?;
    let millis = timestamp
        .parse::<i64>()
        .ok()
        .and_then(|seconds| seconds.checked_mul(1_000))
        .ok_or(PaymentError::InvalidSignature)?;
    if u128::from(now.abs_diff(millis)) > tolerance.as_millis() {
        return Err(PaymentError::ExpiredSignature);
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Notification {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subscription: Option<NotificationSubscription>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSubscription {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    pub auto_renews: bool,
    pub status: SubscriptionStatus,
    pub is_active: bool,
}

#[derive(Deserialize)]
struct Envelope {
    event: Option<Event>,
}

#[derive(Deserialize)]
struct Event {
    #[serde(default)]
    id: Option<String>,
    #[serde(rename = "type")]
    kind: String,
    environment: Option<String>,
    original_app_user_id: Option<String>,
    app_user_id: Option<String>,
    product_id: Option<String>,
    entitlement_ids: Option<Vec<String>>,
    expiration_at_ms: Option<i64>,
    #[serde(default)]
    event_timestamp_ms: Option<i64>,
    #[serde(default)]
    purchased_at_ms: Option<i64>,
    #[serde(default)]
    transaction_id: Option<String>,
    #[serde(default)]
    original_transaction_id: Option<String>,
    period_type: Option<String>,
    cancel_reason: Option<String>,
}
