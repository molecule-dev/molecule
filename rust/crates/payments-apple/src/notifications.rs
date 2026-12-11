//! Offline signature verification for App Store Server Notifications V2.

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{
    NotificationEntitlement, ParsedNotification, PaymentError, PaymentNotification,
};
use openssl::{
    bn::BigNum,
    ecdsa::EcdsaSig,
    hash::MessageDigest,
    nid::Nid,
    sign::Verifier,
    stack::Stack,
    x509::{
        X509, X509StoreContext,
        store::{X509Store, X509StoreBuilder},
        verify::X509VerifyFlags,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use x509_cert::{
    Certificate,
    der::{Decode, SliceReader, asn1::BitStringRef, asn1::ObjectIdentifier},
};

use super::Environment;

#[cfg(test)]
mod tests;

// The identical public CA pinned by the TypeScript bond. Fingerprint SHA-256
// 63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179.
pub const APPLE_ROOT_CA_G3_DER: &[u8] = include_bytes!("apple-root-ca-g3.der");
const APP_STORE_SIGNER: ObjectIdentifier =
    ObjectIdentifier::new_unwrap("1.2.840.113635.100.6.11.1");
const APP_STORE_INTERMEDIATE: ObjectIdentifier =
    ObjectIdentifier::new_unwrap("1.2.840.113635.100.6.2.1");
const OID_KEY_USAGE: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.15");
const OID_BASIC_CONSTRAINTS: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.19");
const KEY_USAGE_DIGITAL_SIGNATURE: u8 = 0x80;
const KEY_USAGE_KEY_CERT_SIGN: u8 = 0x04;
const MAX_JWS_BYTES: usize = 128 * 1024;

pub struct NotificationConfig {
    pub bundle_id: String,
    pub app_apple_id: Option<u64>,
    pub environment: Environment,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub transaction_id: String,
    pub product_id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_renews: Option<bool>,
}

impl From<Notification> for ParsedNotification {
    fn from(notification: Notification) -> Self {
        Self {
            event_type: notification.event_type,
            customer_id: None,
            product_id: Some(notification.product_id),
            price_id: None,
            expires_at: notification.expires_at,
            auto_renews: notification.auto_renews,
            transaction_id: Some(notification.transaction_id),
            status: None,
            data: None,
        }
    }
}

pub struct NotificationVerifier {
    store: X509Store,
    root: Vec<u8>,
    config: NotificationConfig,
    accept_sandbox: bool,
}

struct VerifiedNotification {
    notification: Notification,
    id: Option<String>,
    created_at: Option<i64>,
    revoked: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificationBody {
    signed_payload: String,
}

#[derive(Deserialize)]
struct JwsHeader {
    alg: String,
    x5c: Vec<String>,
    crit: Option<Value>,
    b64: Option<Value>,
}

impl NotificationVerifier {
    pub fn new(config: NotificationConfig) -> Result<Self, PaymentError> {
        Self::with_root(config, APPLE_ROOT_CA_G3_DER)
    }

    pub(crate) fn for_receipts(
        bundle_id: String,
        accept_sandbox: bool,
    ) -> Result<Self, PaymentError> {
        let mut verifier = Self::new(NotificationConfig {
            bundle_id,
            app_apple_id: None,
            environment: Environment::Production,
        })?;
        verifier.accept_sandbox = accept_sandbox;
        Ok(verifier)
    }

    pub fn with_root(config: NotificationConfig, root: &[u8]) -> Result<Self, PaymentError> {
        if config.bundle_id.trim().is_empty() || config.bundle_id.len() > 256 {
            return Err(PaymentError::InvalidInput);
        }
        let certificate = X509::from_der(root).map_err(|_| PaymentError::InvalidSignature)?;
        let mut trust = X509StoreBuilder::new().map_err(|_| PaymentError::InvalidSignature)?;
        trust
            .add_cert(certificate)
            .map_err(|_| PaymentError::InvalidSignature)?;
        trust
            .set_flags(X509VerifyFlags::X509_STRICT)
            .map_err(|_| PaymentError::InvalidSignature)?;
        Ok(Self {
            store: trust.build(),
            root: root.to_vec(),
            config,
            accept_sandbox: false,
        })
    }

    /// Authenticate the outer notification and its nested signed transaction independently.
    ///
    /// Enforces expiry and revocation consistency matching TypeScript `parseV2Notification`.
    pub fn parse(&self, signed_payload: &str) -> Result<Option<Notification>, PaymentError> {
        let Some(verified) = self.parse_verified(signed_payload)? else {
            return Ok(None);
        };
        let notification = verified.notification;
        let now = Utc::now();
        let expires = notification
            .expires_at
            .as_deref()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok());
        if notification.event_type == "renewed"
            && (verified.revoked || !expires.is_some_and(|expires| expires > now))
        {
            return Ok(None);
        }
        if notification.event_type == "expired" && expires.is_some_and(|expires| expires > now) {
            return Ok(None);
        }
        Ok(Some(notification))
    }

    pub(crate) fn verify_notification(
        &self,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let body: NotificationBody =
            serde_json::from_slice(body).map_err(|_| PaymentError::InvalidEvent)?;
        let Some(verified) = self.parse_verified(&body.signed_payload)? else {
            return Ok(None);
        };
        let notification = verified.notification;
        let now = Utc::now();
        let expires = notification
            .expires_at
            .as_deref()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok());
        let entitlement = match notification.event_type.as_str() {
            "renewed" if !verified.revoked && expires.is_some_and(|expires| expires > now) => {
                NotificationEntitlement::Renew {
                    product_id: Some(notification.product_id),
                    price_id: None,
                    expires_at: notification.expires_at,
                    auto_renews: notification.auto_renews.unwrap_or(true),
                }
            }
            "expired" if expires.is_none_or(|expires| expires <= now) => {
                NotificationEntitlement::Revoke
            }
            "refund" | "canceled" => NotificationEntitlement::Revoke,
            _ => return Ok(None),
        };
        let id = verified
            .id
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .ok_or(PaymentError::InvalidEvent)?;
        let created_at = verified
            .created_at
            .filter(|created| *created > 0 && *created <= now.timestamp_millis() + 300_000)
            .ok_or(PaymentError::InvalidEvent)?;
        Ok(Some(PaymentNotification {
            id,
            created_at,
            event_type: notification.event_type,
            transaction_id: notification.transaction_id,
            customer_id: None,
            recurring_receipt: None,
            entitlement,
        }))
    }

    fn parse_verified(
        &self,
        signed_payload: &str,
    ) -> Result<Option<VerifiedNotification>, PaymentError> {
        let envelope = self.verify_jws(signed_payload)?;
        let event = required(&envelope, "notificationType")?;
        if matches!(event, "TEST" | "CONSUMPTION_REQUEST") {
            return Ok(None);
        }
        let data = envelope
            .get("data")
            .and_then(Value::as_object)
            .ok_or(PaymentError::InvalidEvent)?;
        let environment = self.validate_identity(data)?;
        if let Some(expected) = self.config.app_apple_id {
            if data.get("appAppleId").and_then(Value::as_u64) != Some(expected) {
                return Err(PaymentError::InvalidEvent);
            }
        }
        let transaction = self.verify_jws(required(data, "signedTransactionInfo")?)?;
        if self.validate_identity(&transaction)? != environment {
            return Err(PaymentError::InvalidEvent);
        }
        let transaction_id = transaction
            .get("originalTransactionId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                transaction
                    .get("transactionId")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
            })
            .ok_or(PaymentError::InvalidEvent)?;
        let product_id = required(&transaction, "productId")?;
        let expires_at = transaction
            .get("expiresDate")
            .map(|value| {
                value
                    .as_i64()
                    .and_then(DateTime::<Utc>::from_timestamp_millis)
                    .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .ok_or(PaymentError::InvalidEvent)
            })
            .transpose()?;
        let expected_env = match environment {
            Environment::Production => "Production",
            Environment::Sandbox => "Sandbox",
        };
        let auto_renews = data
            .get("signedRenewalInfo")
            .and_then(Value::as_str)
            .and_then(|signed| self.verify_jws(signed).ok())
            .and_then(|renewal| {
                if let Some(orig) = renewal.get("originalTransactionId")
                    && orig.as_str() != Some(transaction_id)
                {
                    return None;
                }
                if let Some(env) = renewal.get("environment")
                    && env.as_str() != Some(expected_env)
                {
                    return None;
                }
                match renewal.get("autoRenewStatus").and_then(Value::as_u64) {
                    Some(0) => Some(false),
                    Some(1) => Some(true),
                    _ => None,
                }
            });
        Ok(Some(VerifiedNotification {
            notification: Notification {
                transaction_id: transaction_id.to_owned(),
                product_id: product_id.to_owned(),
                event_type: event_type(event),
                expires_at,
                auto_renews,
            },
            id: envelope
                .get("notificationUUID")
                .and_then(Value::as_str)
                .map(str::to_owned),
            created_at: envelope.get("signedDate").and_then(Value::as_i64),
            revoked: transaction.get("revocationDate").is_some_and(|value| {
                value.as_i64().is_some_and(|millis| millis != 0)
                    || value.as_str().is_some_and(|text| !text.is_empty())
            }),
        }))
    }

    fn validate_identity(&self, payload: &Map<String, Value>) -> Result<Environment, PaymentError> {
        let environment = match required(payload, "environment")? {
            "Production" => Environment::Production,
            "Sandbox" => Environment::Sandbox,
            _ => return Err(PaymentError::InvalidEvent),
        };
        if required(payload, "bundleId")? != self.config.bundle_id
            || !(environment == self.config.environment
                || self.accept_sandbox && environment == Environment::Sandbox)
        {
            return Err(PaymentError::InvalidEvent);
        }
        Ok(environment)
    }

    pub fn verify_jws(&self, input: &str) -> Result<Map<String, Value>, PaymentError> {
        if input.len() > MAX_JWS_BYTES {
            return Err(PaymentError::InvalidSignature);
        }
        let (signing_input, signature) = input
            .rsplit_once('.')
            .ok_or(PaymentError::InvalidSignature)?;
        let (header, payload) = signing_input
            .split_once('.')
            .ok_or(PaymentError::InvalidSignature)?;
        if payload.contains('.') {
            return Err(PaymentError::InvalidSignature);
        }
        let header = URL_SAFE_NO_PAD
            .decode(header)
            .map_err(|_| PaymentError::InvalidSignature)?;
        let header: JwsHeader =
            serde_json::from_slice(&header).map_err(|_| PaymentError::InvalidSignature)?;
        if header.alg != "ES256"
            || header.crit.is_some()
            || header.b64.is_some()
            || !matches!(header.x5c.len(), 2 | 3)
        {
            return Err(PaymentError::InvalidSignature);
        }
        let chain = header
            .x5c
            .iter()
            .map(|cert| {
                STANDARD
                    .decode(cert)
                    .map_err(|_| PaymentError::InvalidSignature)
            })
            .collect::<Result<Vec<_>, _>>()?;
        if chain
            .get(2)
            .is_some_and(|certificate| certificate != &self.root)
            || !check_cert_constraints(
                &chain[0],
                false,
                KEY_USAGE_DIGITAL_SIGNATURE,
                APP_STORE_SIGNER,
            )?
            || !check_cert_constraints(
                &chain[1],
                true,
                KEY_USAGE_KEY_CERT_SIGN,
                APP_STORE_INTERMEDIATE,
            )?
        {
            return Err(PaymentError::InvalidSignature);
        }
        let leaf = X509::from_der(&chain[0]).map_err(|_| PaymentError::InvalidSignature)?;
        let issuer = X509::from_der(&chain[1]).map_err(|_| PaymentError::InvalidSignature)?;
        let mut intermediates = Stack::new().map_err(|_| PaymentError::InvalidSignature)?;
        intermediates
            .push(issuer)
            .map_err(|_| PaymentError::InvalidSignature)?;
        let mut context = X509StoreContext::new().map_err(|_| PaymentError::InvalidSignature)?;
        let trusted = context
            .init(&self.store, &leaf, &intermediates, |context| {
                context.verify_cert()
            })
            .map_err(|_| PaymentError::InvalidSignature)?;
        if !trusted {
            return Err(PaymentError::InvalidSignature);
        }
        let public = leaf
            .public_key()
            .map_err(|_| PaymentError::InvalidSignature)?;
        let ec = public
            .ec_key()
            .map_err(|_| PaymentError::InvalidSignature)?;
        if ec.group().curve_name() != Some(Nid::X9_62_PRIME256V1) {
            return Err(PaymentError::InvalidSignature);
        }
        let signature = URL_SAFE_NO_PAD
            .decode(signature)
            .map_err(|_| PaymentError::InvalidSignature)?;
        if signature.len() != 64 {
            return Err(PaymentError::InvalidSignature);
        }
        let (r, s) = signature.split_at(32);
        let r = BigNum::from_slice(r).map_err(|_| PaymentError::InvalidSignature)?;
        let s = BigNum::from_slice(s).map_err(|_| PaymentError::InvalidSignature)?;
        let signature = EcdsaSig::from_private_components(r, s)
            .and_then(|signature| signature.to_der())
            .map_err(|_| PaymentError::InvalidSignature)?;
        let mut verifier = Verifier::new(MessageDigest::sha256(), &public)
            .map_err(|_| PaymentError::InvalidSignature)?;
        let valid = verifier
            .verify_oneshot(&signature, signing_input.as_bytes())
            .map_err(|_| PaymentError::InvalidSignature)?;
        if !valid {
            return Err(PaymentError::InvalidSignature);
        }
        let payload = URL_SAFE_NO_PAD
            .decode(payload)
            .map_err(|_| PaymentError::InvalidEvent)?;
        serde_json::from_slice(&payload).map_err(|_| PaymentError::InvalidEvent)
    }
}

fn check_cert_constraints(
    encoded: &[u8],
    expect_ca: bool,
    required_key_usage: u8,
    role_oid: ObjectIdentifier,
) -> Result<bool, PaymentError> {
    let certificate = Certificate::from_der(encoded).map_err(|_| PaymentError::InvalidSignature)?;
    let Some(extensions) = certificate.tbs_certificate.extensions else {
        return Ok(false);
    };
    let mut role_count = 0usize;
    let mut has_usage = false;
    let mut is_ca = false;
    for extension in extensions {
        if extension.extn_id == role_oid {
            role_count += 1;
        } else if extension.extn_id == OID_KEY_USAGE {
            let bits = BitStringRef::from_der(extension.extn_value.as_bytes())
                .map_err(|_| PaymentError::InvalidSignature)?;
            has_usage = bits
                .raw_bytes()
                .first()
                .is_some_and(|byte| (byte & required_key_usage) == required_key_usage);
        } else if extension.extn_id == OID_BASIC_CONSTRAINTS {
            is_ca = basic_constraints_ca(extension.extn_value.as_bytes())?;
        }
    }
    Ok(role_count == 1 && has_usage && is_ca == expect_ca)
}

fn basic_constraints_ca(der: &[u8]) -> Result<bool, PaymentError> {
    use x509_cert::der::{Reader, Tag};

    let mut reader = SliceReader::new(der).map_err(|_| PaymentError::InvalidSignature)?;
    reader
        .sequence(|seq| {
            if seq.is_finished() {
                return Ok(false);
            }
            if seq.peek_tag()? == Tag::Boolean {
                let ca: bool = seq.decode()?;
                if !seq.is_finished() {
                    let _: x509_cert::der::AnyRef<'_> = seq.decode()?;
                }
                Ok(ca)
            } else {
                let _: x509_cert::der::AnyRef<'_> = seq.decode()?;
                Ok(false)
            }
        })
        .map_err(|_| PaymentError::InvalidSignature)
}

fn required<'a>(payload: &'a Map<String, Value>, field: &str) -> Result<&'a str, PaymentError> {
    payload
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(PaymentError::InvalidEvent)
}

pub(crate) fn event_type(input: &str) -> String {
    match input {
        "SUBSCRIBED"
        | "DID_RENEW"
        | "DID_CHANGE_RENEWAL_STATUS"
        | "DID_CHANGE_RENEWAL_PREF"
        | "OFFER_REDEEMED"
        | "PRICE_INCREASE"
        | "RENEWAL_EXTENDED"
        | "INITIAL_BUY"
        | "INTERACTIVE_RENEWAL"
        | "DID_RECOVER"
        | "PRICE_INCREASE_CONSENT"
        | "REFUND_REVERSED" => "renewed".to_owned(),
        "DID_FAIL_TO_RENEW" | "EXPIRED" | "GRACE_PERIOD_EXPIRED" => "expired".to_owned(),
        "REFUND" => "refund".to_owned(),
        "CANCEL" | "REVOKE" => "canceled".to_owned(),
        _ => input.to_ascii_lowercase(),
    }
}
