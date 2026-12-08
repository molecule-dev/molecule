use std::time::Duration;

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http::{HeaderMap, header};
use molecule_api::{
    middleware::body::MAX_JSON_BYTES,
    payments::{PaymentError, SubscriptionStatus},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::subscriber::stamp;

const SIGNATURE_HEADER: &str = "x-revenuecat-webhook-signature";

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
        let tolerance = std::env::var("REVENUECAT_WEBHOOK_TOLERANCE_SECONDS")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(300);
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

    pub fn verify(
        &self,
        headers: &HeaderMap,
        raw: &[u8],
        now: DateTime<Utc>,
    ) -> Result<Option<Notification>, PaymentError> {
        if self.authorization.is_none() && self.signing_secret.is_none() {
            return Err(PaymentError::Unsupported);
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
                .get(SIGNATURE_HEADER)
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
        let envelope: Envelope =
            serde_json::from_slice(raw).map_err(|_| PaymentError::InvalidEvent)?;
        let event = envelope.event.ok_or(PaymentError::InvalidEvent)?;
        self.normalize(event, now.timestamp_millis())
    }

    fn normalize(&self, event: Event, now: i64) -> Result<Option<Notification>, PaymentError> {
        if event.kind.is_empty() {
            return Err(PaymentError::InvalidEvent);
        }
        if event.kind == "TEST" {
            return Ok(Some(Notification {
                kind: "test".into(),
                subscription: None,
            }));
        }
        if !self.allow_sandbox
            && event
                .environment
                .as_deref()
                .is_some_and(|env| env.eq_ignore_ascii_case("SANDBOX"))
        {
            return Ok(None);
        }
        let notification = match event.kind.as_str() {
            "INITIAL_PURCHASE" | "NON_RENEWING_PURCHASE" => "created".into(),
            "RENEWAL"
            | "UNCANCELLATION"
            | "PRODUCT_CHANGE"
            | "SUBSCRIPTION_EXTENDED"
            | "REFUND_REVERSED"
            | "TEMPORARY_ENTITLEMENT_GRANT" => "renewed".into(),
            "EXPIRATION" => "expired".into(),
            "SUBSCRIPTION_PAUSED" => "paused".into(),
            "CANCELLATION" if event.is_refund() => "refund".into(),
            "CANCELLATION" => "unsubscribed".into(),
            kind => kind.to_ascii_lowercase(),
        };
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
            let status = event.status(now);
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
    #[serde(rename = "type")]
    kind: String,
    environment: Option<String>,
    original_app_user_id: Option<String>,
    app_user_id: Option<String>,
    product_id: Option<String>,
    entitlement_ids: Option<Vec<String>>,
    expiration_at_ms: Option<i64>,
    period_type: Option<String>,
    cancel_reason: Option<String>,
}

impl Event {
    fn is_refund(&self) -> bool {
        self.cancel_reason.as_deref() == Some("CUSTOMER_SUPPORT")
    }

    fn status(&self, now: i64) -> SubscriptionStatus {
        match self.kind.as_str() {
            "CANCELLATION" if self.is_refund() => SubscriptionStatus::Canceled,
            "EXPIRATION" => SubscriptionStatus::Expired,
            "SUBSCRIPTION_PAUSED" => SubscriptionStatus::Paused,
            "BILLING_ISSUE" => SubscriptionStatus::PastDue,
            _ if self.expiration_at_ms.is_some_and(|expiry| expiry <= now) => {
                SubscriptionStatus::Expired
            }
            _ if self
                .period_type
                .as_deref()
                .is_some_and(|period| period.eq_ignore_ascii_case("TRIAL")) =>
            {
                SubscriptionStatus::Trialing
            }
            _ => SubscriptionStatus::Active,
        }
    }
}
