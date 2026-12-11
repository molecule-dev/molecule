//! Legacy App Store subscription-receipt verification with explicit sandbox isolation.

mod notifications;

pub use notifications::{
    APPLE_ROOT_CA_G3_DER, Notification, NotificationConfig, NotificationVerifier,
};

use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{HeaderMap, Method, header};
use molecule_api::{
    http::HttpError,
    payments::{
        NormalizedSubscription, NotificationEntitlement, ParsedNotification, PaymentError,
        PaymentNotification, PaymentProvider, SubscriptionStatus, VerificationFlow,
        VerifiedSubscription,
    },
    secrets::{ConfigNotConfigured, Definition, Definitions},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde_json::{Map, Value, json as value};
use url::Url;

const MAX_RECEIPT_BYTES: usize = 512 * 1024;

pub struct Config {
    pub shared_secret: String,
    pub production_endpoint: String,
    pub sandbox_endpoint: String,
    pub allow_sandbox: bool,
    pub bundle_id: Option<String>,
    pub timeout: Duration,
}

impl Config {
    pub fn new(shared_secret: String) -> Self {
        Self {
            shared_secret,
            production_endpoint: "https://buy.itunes.apple.com/verifyReceipt".to_owned(),
            sandbox_endpoint: "https://sandbox.itunes.apple.com/verifyReceipt".to_owned(),
            allow_sandbox: false,
            bundle_id: None,
            timeout: Duration::from_secs(15),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Environment {
    Production,
    Sandbox,
}

pub struct AppleStore {
    secret: String,
    production: ServiceClient,
    sandbox: Option<ServiceClient>,
    bundle_id: Option<String>,
    notifications: Option<NotificationVerifier>,
}

pub struct Receipt {
    status: u64,
    raw: Value,
}

impl Receipt {
    pub fn status(&self) -> u64 {
        self.status
    }

    pub fn raw(&self) -> &Value {
        &self.raw
    }

    pub fn latest_subscription(&self) -> Option<&Value> {
        let purchases = self.raw["latest_receipt_info"]
            .as_array()
            .or_else(|| self.raw["receipt"]["in_app"].as_array())?;
        let mut newest = None;
        for item in purchases {
            if let Some(expiry) = millis(&item["expires_date_ms"]) {
                if newest.is_none_or(|(recorded, _)| expiry > recorded) {
                    newest = Some((expiry, item));
                }
            }
        }
        newest.map(|(_, item)| item)
    }

    pub fn auto_renews(&self, transaction: &str) -> Option<bool> {
        let renewal = self.raw["pending_renewal_info"]
            .as_array()?
            .iter()
            .find(|renewal| renewal["original_transaction_id"].as_str() == Some(transaction))?;
        match renewal["auto_renew_status"].as_str() {
            Some("1") => Some(true),
            Some("0") => Some(false),
            _ => None,
        }
    }
}

impl AppleStore {
    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(Definition {
            help_url: Some("https://appstoreconnect.apple.com/".to_owned()),
            ..Definition::required(
                "APPLE_SHARED_SECRET",
                "Apple app-specific shared secret — App Store Connect → your app → App Information → App-Specific Shared Secret (for receipt validation).",
            )
        });
        definitions.register(Definition {
            required: false,
            ..Definition::required(
                "APPLE_IAP_BUNDLE_ID",
                "App Store bundle ID — Required to accept signed App Store Server Notifications V2.",
            )
        });
    }

    pub fn from_env() -> Result<Self, PaymentError> {
        let shared_secret = std::env::var("APPLE_SHARED_SECRET")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "APPLE_SHARED_SECRET",
                    Some("payments"),
                ))
            })?;
        let allow_sandbox = std::env::var("APPLE_ALLOW_SANDBOX_RECEIPTS")
            .ok()
            .is_some_and(|value| value == "true");
        let bundle_id = std::env::var("APPLE_IAP_BUNDLE_ID")
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        Self::new(Config {
            allow_sandbox,
            bundle_id,
            ..Config::new(shared_secret)
        })
    }

    pub fn new(config: Config) -> Result<Self, PaymentError> {
        if config.shared_secret.trim().is_empty()
            || config.shared_secret.len() > 1024
            || config
                .bundle_id
                .as_ref()
                .is_some_and(|id| id.trim().is_empty() || id.len() > 256)
        {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let production = client(&config.production_endpoint, config.timeout)?;
        let sandbox = config
            .allow_sandbox
            .then(|| client(&config.sandbox_endpoint, config.timeout))
            .transpose()?;
        let notifications = config
            .bundle_id
            .as_ref()
            .map(|id| NotificationVerifier::for_receipts(id.clone(), config.allow_sandbox))
            .transpose()?;
        Ok(Self {
            secret: config.shared_secret,
            production,
            sandbox,
            bundle_id: config.bundle_id,
            notifications,
        })
    }

    /// Fetch a receipt without granting an entitlement. Sandbox calls require explicit activation.
    pub async fn inspect_receipt(
        &self,
        receipt: &str,
        environment: Environment,
    ) -> Result<Receipt, PaymentError> {
        if receipt.is_empty()
            || receipt.len() > MAX_RECEIPT_BYTES
            || receipt.bytes().any(|byte| !byte.is_ascii())
        {
            return Err(PaymentError::InvalidInput);
        }
        let client = match environment {
            Environment::Production => &self.production,
            Environment::Sandbox => self.sandbox.as_ref().ok_or(PaymentError::Unsupported)?,
        };
        let request = client
            .request(Method::POST, &[])?
            .header(header::ACCEPT, "application/json")
            .json(&value!({
                "receipt-data":receipt, "password":self.secret, "exclude-old-transactions":true,
            }));
        let raw: Value = json(accepted(send(request).await?)?).await?;
        let status = raw["status"].as_u64().ok_or(HttpError::InvalidResponse)?;
        Ok(Receipt { status, raw })
    }

    async fn verify_receipt_response(
        &self,
        receipt: &str,
    ) -> Result<Option<Receipt>, PaymentError> {
        let mut response = self
            .inspect_receipt(receipt, Environment::Production)
            .await?;
        if response.status == 21007 && self.sandbox.is_some() {
            response = self.inspect_receipt(receipt, Environment::Sandbox).await?;
        }
        if response.status == 21004 {
            return Err(HttpError::InvalidConfiguration.into());
        }
        if response.status != 0
            || (self.sandbox.is_none() && response.raw["environment"].as_str() == Some("Sandbox"))
            || self.bundle_id.as_deref().is_some_and(|expected| {
                response.raw["receipt"]["bundle_id"].as_str() != Some(expected)
            })
        {
            return Ok(None);
        }
        Ok(Some(response))
    }

    /// Parse either a V2 signed JWS notification or a V1 receipt-backed notification.
    pub async fn parse_notification(
        &self,
        body: &[u8],
    ) -> Result<Option<ParsedNotification>, PaymentError> {
        let payload: Map<String, Value> =
            serde_json::from_slice(body).map_err(|_| PaymentError::InvalidEvent)?;
        if let Some(signed) = payload.get("signedPayload").and_then(Value::as_str) {
            let verifier = self
                .notifications
                .as_ref()
                .ok_or(PaymentError::Unsupported)?;
            return Ok(verifier.parse(signed)?.map(ParsedNotification::from));
        }
        let Some(parsed) = self.verify_v1_notification(&payload).await? else {
            return Ok(None);
        };
        Ok(Some(ParsedNotification {
            event_type: parsed.event_type,
            customer_id: None,
            product_id: Some(parsed.product_id),
            price_id: None,
            expires_at: parsed.expires_at,
            auto_renews: parsed.auto_renews,
            transaction_id: Some(parsed.transaction_id),
            status: None,
            data: None,
        }))
    }

    async fn verify_v1_notification(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Option<VerifiedV1>, PaymentError> {
        let raw_type = payload
            .get("notification_type")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or(PaymentError::InvalidEvent)?;
        if matches!(raw_type, "TEST" | "CONSUMPTION_REQUEST") {
            return Ok(None);
        }
        let event_type = notifications::event_type(raw_type);
        let latest_receipt = payload
            .get("unified_receipt")
            .and_then(|unified| unified.get("latest_receipt"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .or_else(|| {
                payload
                    .get("latest_receipt")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
            })
            .ok_or(PaymentError::InvalidEvent)?;
        let Some(response) = self.verify_receipt_response(latest_receipt).await? else {
            return Ok(None);
        };
        let Some(subscription) = response.latest_subscription() else {
            return Ok(None);
        };
        let now = Utc::now().timestamp_millis();
        let is_active = active(subscription, now);
        let is_canceled = canceled(subscription);
        let Some(transaction_id) = nonempty(&subscription["original_transaction_id"]) else {
            return Ok(None);
        };
        let Some(product_id) = nonempty(&subscription["product_id"]) else {
            return Ok(None);
        };
        if (event_type == "renewed" && !is_active)
            || (event_type == "expired" && is_active)
            || (matches!(event_type.as_str(), "canceled" | "refund") && !is_canceled)
        {
            return Ok(None);
        }
        let expires_at = millis(&subscription["expires_date_ms"])
            .and_then(DateTime::<Utc>::from_timestamp_millis)
            .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true));
        let auto_renews = response.auto_renews(transaction_id);
        let event_ts = millis(&subscription["cancellation_date_ms"])
            .or_else(|| millis(&subscription["purchase_date_ms"]))
            .or_else(|| millis(&subscription["expires_date_ms"]))
            .unwrap_or(now);
        let mut id = format!("v1:{raw_type}:{transaction_id}:{event_ts}");
        id.truncate(128);
        Ok(Some(VerifiedV1 {
            id,
            created_at: event_ts,
            event_type,
            transaction_id: transaction_id.to_owned(),
            product_id: product_id.to_owned(),
            expires_at,
            auto_renews,
        }))
    }
}

struct VerifiedV1 {
    id: String,
    created_at: i64,
    event_type: String,
    transaction_id: String,
    product_id: String,
    expires_at: Option<String>,
    auto_renews: Option<bool>,
}

#[async_trait]
impl PaymentProvider for AppleStore {
    fn provider_name(&self) -> &'static str {
        "apple"
    }

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Receipt
    }

    async fn verify_notification(
        &self,
        _headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let payload: Map<String, Value> =
            serde_json::from_slice(body).map_err(|_| PaymentError::InvalidEvent)?;
        if payload.get("signedPayload").is_some() {
            let verifier = self
                .notifications
                .as_ref()
                .ok_or(PaymentError::Unsupported)?;
            return verifier.verify_notification(body);
        }
        let Some(v1) = self.verify_v1_notification(&payload).await? else {
            return Ok(None);
        };
        let entitlement = match v1.event_type.as_str() {
            "renewed" => NotificationEntitlement::Renew {
                product_id: Some(v1.product_id),
                price_id: None,
                expires_at: v1.expires_at,
                auto_renews: v1.auto_renews.unwrap_or(true),
            },
            "expired" | "refund" | "canceled" => NotificationEntitlement::Revoke,
            _ => return Ok(None),
        };
        Ok(Some(PaymentNotification {
            id: v1.id,
            created_at: v1.created_at,
            event_type: v1.event_type,
            transaction_id: v1.transaction_id,
            customer_id: None,
            recurring_receipt: None,
            entitlement,
        }))
    }

    async fn verify_receipt(
        &self,
        receipt: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        if product.trim().is_empty() || product.len() > 256 {
            return Err(PaymentError::InvalidInput);
        }
        let Some(response) = self.verify_receipt_response(receipt).await? else {
            return Ok(None);
        };
        let Some(subscription) = response.latest_subscription() else {
            return Ok(None);
        };
        let now = Utc::now().timestamp_millis();
        if subscription["product_id"].as_str() != Some(product) || !active(subscription, now) {
            return Ok(None);
        }
        let Some(transaction) = nonempty(&subscription["original_transaction_id"]) else {
            return Ok(None);
        };
        let Some(expiry) = millis(&subscription["expires_date_ms"])
            .and_then(DateTime::<Utc>::from_timestamp_millis)
        else {
            return Ok(None);
        };
        Ok(Some(VerifiedSubscription {
            product_id: product.to_owned(),
            price_id: None,
            transaction_id: Some(transaction.to_owned()),
            expires_at: Some(expiry.to_rfc3339_opts(SecondsFormat::Millis, true)),
            auto_renews: Some(response.auto_renews(transaction).unwrap_or(true)),
            data: subscription.clone(),
        }))
    }
}

pub fn normalize_subscription(
    subscription: Value,
    response: Option<&Receipt>,
) -> NormalizedSubscription {
    let is_active = active(&subscription, Utc::now().timestamp_millis());
    let status = if canceled(&subscription) {
        SubscriptionStatus::Canceled
    } else if !is_active {
        SubscriptionStatus::Expired
    } else if subscription["is_trial_period"].as_str() == Some("true") {
        SubscriptionStatus::Trialing
    } else {
        SubscriptionStatus::Active
    };
    let transaction = nonempty(&subscription["original_transaction_id"]).unwrap_or_default();
    NormalizedSubscription {
        provider: "apple".to_owned(),
        subscription_id: transaction.to_owned(),
        product_id: nonempty(&subscription["product_id"])
            .unwrap_or_default()
            .to_owned(),
        status,
        is_active,
        current_period_start: millis(&subscription["purchase_date_ms"]),
        current_period_end: millis(&subscription["expires_date_ms"]),
        will_renew: Some(
            response
                .and_then(|receipt| receipt.auto_renews(transaction))
                .unwrap_or(is_active),
        ),
        canceled_at: millis(&subscription["cancellation_date_ms"]),
        raw_data: subscription,
    }
}

pub fn describe_status(status: u64) -> &'static str {
    match status {
        0 => "Receipt verified",
        21000 => "Apple did not accept the request format",
        21002 => "Receipt data was malformed or missing",
        21003 => "Receipt could not be authenticated",
        21004 => "Apple rejected the configured shared secret",
        21005 => "Receipt server temporarily unavailable",
        21006 => "Receipt subscription expired",
        21007 => "Sandbox receipt submitted to production",
        21008 => "Production receipt submitted to sandbox",
        21009 => "Receipt server internal error",
        21010 => "Receipt account could not be found",
        _ => "Unrecognized Apple receipt status",
    }
}

pub fn is_subscription_active(subscription: &Value) -> bool {
    active(subscription, Utc::now().timestamp_millis())
}

fn active(subscription: &Value, now: i64) -> bool {
    !canceled(subscription)
        && millis(&subscription["expires_date_ms"]).is_some_and(|expiry| expiry > now)
}

fn canceled(subscription: &Value) -> bool {
    nonempty(&subscription["cancellation_date"]).is_some()
        || nonempty(&subscription["cancellation_date_ms"]).is_some()
        || millis(&subscription["cancellation_date_ms"]).is_some()
}

fn millis(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return (number >= 0).then_some(number);
    }
    let text = value.as_str()?;
    if text.is_empty() || text.len() > 16 || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.is_empty())
}

fn client(endpoint: &str, timeout: Duration) -> Result<ServiceClient, PaymentError> {
    let url = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_endpoint(&url) {
        return Err(HttpError::InvalidConfiguration.into());
    }
    Ok(ServiceClient::new(url.as_str(), None, timeout)?)
}
