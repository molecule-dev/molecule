//! Offline signature verification for App Store Server Notifications V2.

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::PaymentError;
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
    der::{Decode, asn1::ObjectIdentifier},
};

use super::Environment;

#[cfg(test)]
mod tests;

// The identical public CA pinned by the TypeScript bond. Fingerprint SHA-256
// 63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179.
const APPLE_ROOT_G3: &[u8] = include_bytes!("apple-root-ca-g3.der");
const APP_STORE_SIGNER: ObjectIdentifier =
    ObjectIdentifier::new_unwrap("1.2.840.113635.100.6.11.1");
const APP_STORE_INTERMEDIATE: ObjectIdentifier =
    ObjectIdentifier::new_unwrap("1.2.840.113635.100.6.2.1");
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

pub struct NotificationVerifier {
    store: X509Store,
    root: Vec<u8>,
    config: NotificationConfig,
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
        Self::with_root(config, APPLE_ROOT_G3)
    }

    fn with_root(config: NotificationConfig, root: &[u8]) -> Result<Self, PaymentError> {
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
        })
    }

    /// Authenticate the outer notification and its nested signed transaction independently.
    pub fn parse(&self, signed_payload: &str) -> Result<Option<Notification>, PaymentError> {
        let envelope = self.verify_jws(signed_payload)?;
        let event = required(&envelope, "notificationType")?;
        if event == "TEST" {
            return Ok(None);
        }
        let data = envelope
            .get("data")
            .and_then(Value::as_object)
            .ok_or(PaymentError::InvalidEvent)?;
        self.validate_identity(data)?;
        if let Some(expected) = self.config.app_apple_id {
            if data.get("appAppleId").and_then(Value::as_u64) != Some(expected) {
                return Err(PaymentError::InvalidEvent);
            }
        }
        let transaction = self.verify_jws(required(data, "signedTransactionInfo")?)?;
        self.validate_identity(&transaction)?;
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
        let auto_renews = data
            .get("signedRenewalInfo")
            .and_then(Value::as_str)
            .and_then(|signed| self.verify_jws(signed).ok())
            .and_then(|renewal| {
                if renewal.get("originalTransactionId").and_then(Value::as_str)
                    != Some(transaction_id)
                {
                    return None;
                }
                match renewal.get("autoRenewStatus").and_then(Value::as_u64) {
                    Some(0) => Some(false),
                    Some(1) => Some(true),
                    _ => None,
                }
            });
        Ok(Some(Notification {
            transaction_id: transaction_id.to_owned(),
            product_id: product_id.to_owned(),
            event_type: event_type(event),
            expires_at,
            auto_renews,
        }))
    }

    fn validate_identity(&self, payload: &Map<String, Value>) -> Result<(), PaymentError> {
        let environment = match self.config.environment {
            Environment::Production => "Production",
            Environment::Sandbox => "Sandbox",
        };
        if required(payload, "bundleId")? != self.config.bundle_id
            || required(payload, "environment")? != environment
        {
            return Err(PaymentError::InvalidEvent);
        }
        Ok(())
    }

    fn verify_jws(&self, input: &str) -> Result<Map<String, Value>, PaymentError> {
        if input.len() > MAX_JWS_BYTES {
            return Err(PaymentError::InvalidSignature);
        }
        let (signing_input, signature) = input
            .rsplit_once('.')
            .ok_or(PaymentError::InvalidSignature)?;
        let (header, payload) = signing_input
            .split_once('.')
            .ok_or(PaymentError::InvalidSignature)?;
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
            || !has_extension(&chain[0], APP_STORE_SIGNER)?
            || !has_extension(&chain[1], APP_STORE_INTERMEDIATE)?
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

fn has_extension(encoded: &[u8], oid: ObjectIdentifier) -> Result<bool, PaymentError> {
    let certificate = Certificate::from_der(encoded).map_err(|_| PaymentError::InvalidSignature)?;
    Ok(certificate
        .tbs_certificate
        .extensions
        .is_some_and(|extensions| {
            extensions
                .into_iter()
                .filter(|extension| extension.extn_id == oid)
                .count()
                == 1
        }))
}

fn required<'a>(payload: &'a Map<String, Value>, field: &str) -> Result<&'a str, PaymentError> {
    payload
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(PaymentError::InvalidEvent)
}

fn event_type(input: &str) -> String {
    match input {
        "SUBSCRIBED"
        | "DID_RENEW"
        | "DID_CHANGE_RENEWAL_STATUS"
        | "DID_CHANGE_RENEWAL_PREF"
        | "OFFER_REDEEMED"
        | "PRICE_INCREASE"
        | "RENEWAL_EXTENDED"
        | "REFUND_REVERSED" => "renewed".to_owned(),
        "DID_FAIL_TO_RENEW" | "EXPIRED" | "GRACE_PERIOD_EXPIRED" => "expired".to_owned(),
        "REFUND" | "CONSUMPTION_REQUEST" => "refund".to_owned(),
        "REVOKE" => "canceled".to_owned(),
        _ => input.to_ascii_lowercase(),
    }
}
