use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{HeaderMap, Method, header};
use indexmap::IndexMap;
use molecule_api::{
    http::HttpError,
    payments::{
        NormalizedSubscription, NotificationAuthentication, PaymentError, PaymentNotification,
        PaymentProvider, SubscriptionStatus, VerificationFlow, VerifiedSubscription,
    },
    secrets::{ConfigNotConfigured, Definition, Definitions},
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json as value};
use url::Url;
use uuid::Uuid;

use crate::webhook::WebhookAuthentication;

/// Default RevenueCat REST API v1 base URL.
pub const REVENUECAT_API_BASE_URL: &str = "https://api.revenuecat.com/v1";

/// Register RevenueCat secret definitions in the application's secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    let mut secret_key = Definition::required(
        "REVENUECAT_SECRET_API_KEY",
        "RevenueCat Secret API key (v1) for server-side subscriber verification.",
    );
    secret_key.help_url = Some("https://app.revenuecat.com/".to_owned());

    let mut webhook_auth = Definition::required(
        "REVENUECAT_WEBHOOK_AUTHORIZATION",
        "Shared Authorization header value configured on RevenueCat webhooks.",
    );
    webhook_auth.required = false;
    webhook_auth.help_url = Some("https://app.revenuecat.com/".to_owned());

    let mut webhook_secret = Definition::required(
        "REVENUECAT_WEBHOOK_SIGNING_SECRET",
        "HMAC-SHA256 signing secret configured for X-RevenueCat-Webhook-Signature verification.",
    );
    webhook_secret.required = false;
    webhook_secret.help_url = Some("https://app.revenuecat.com/".to_owned());

    definitions.register_many([secret_key, webhook_auth, webhook_secret]);
}

pub struct Config {
    pub base_url: String,
    pub allow_sandbox: bool,
    pub timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: REVENUECAT_API_BASE_URL.into(),
            allow_sandbox: false,
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct RevenueCat {
    http: Option<ServiceClient>,
    allow_sandbox: bool,
    webhook: Option<WebhookAuthentication>,
}

impl RevenueCat {
    pub fn new(key: Option<&str>, config: Config) -> Result<Self, PaymentError> {
        let normalized_url = config.base_url.trim_end_matches('/');
        let endpoint = Url::parse(normalized_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let http = key
            .filter(|key| !key.trim().is_empty())
            .map(|key| {
                ServiceClient::new(
                    endpoint.as_str(),
                    Some((header::AUTHORIZATION, format!("Bearer {key}"))),
                    config.timeout,
                )
            })
            .transpose()?;
        Ok(Self {
            http,
            allow_sandbox: config.allow_sandbox,
            webhook: None,
        })
    }

    pub fn with_webhook_authentication(mut self, webhook: WebhookAuthentication) -> Self {
        self.webhook = Some(webhook);
        self
    }

    pub fn from_env() -> Result<Self, PaymentError> {
        let config = Config::default();
        let webhook = WebhookAuthentication::from_env();
        let mut provider = Self::new(
            std::env::var("REVENUECAT_SECRET_API_KEY").ok().as_deref(),
            Config {
                base_url: std::env::var("REVENUECAT_BASE_URL")
                    .ok()
                    .filter(|url| !url.trim().is_empty())
                    .unwrap_or(config.base_url),
                allow_sandbox: std::env::var("REVENUECAT_ALLOW_SANDBOX").as_deref() == Ok("true"),
                ..config
            },
        )?;
        if webhook.is_configured() {
            provider.webhook = Some(webhook);
        }
        Ok(provider)
    }

    /// The provider may create an empty subscriber when this ID has no history.
    pub async fn subscriber(&self, app_user_id: &str) -> Result<Subscriber, PaymentError> {
        let http = self.http.as_ref().ok_or_else(|| {
            PaymentError::NotConfigured(ConfigNotConfigured::new(
                "REVENUECAT_SECRET_API_KEY",
                Some("payments"),
            ))
        })?;
        let request = http
            .request(Method::GET, &["subscribers", app_user_id])?
            .header(header::ACCEPT, "application/json");
        let body: SubscriberResponse = json(accepted(send(request).await?)?).await?;
        Ok(body.subscriber)
    }

    async fn verify(
        &self,
        app_user_id: &str,
        product: &str,
        canonical_user: Option<Uuid>,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        if canonical_user.is_some_and(|owner| owner.to_string() != app_user_id) {
            return Err(PaymentError::OwnershipMismatch);
        }
        let subscriber = match self.subscriber(app_user_id).await {
            Ok(value) => value,
            Err(error @ PaymentError::NotConfigured(_)) => return Err(error),
            Err(PaymentError::Unsupported) => return Err(PaymentError::Unsupported),
            Err(_) => return Ok(None),
        };
        let original = subscriber
            .original_app_user_id
            .as_deref()
            .unwrap_or(app_user_id);
        let Some(matched) = subscriber.find_subscription(product) else {
            return Ok(None);
        };
        let subscription = matched.subscription;
        if (!self.allow_sandbox && subscription.is_sandbox == Some(true))
            || !subscription.is_active(Utc::now())
        {
            return Ok(None);
        }
        Ok(Some(VerifiedSubscription {
            product_id: matched.product_id.into(),
            price_id: matched.entitlement_id.map(str::to_owned),
            transaction_id: subscription.transaction_id(),
            expires_at: subscription.effective_expiry().map(stamp),
            auto_renews: Some(subscription.will_renew()),
            data: value!({"customerId":original,"appUserId":app_user_id,"entitlementId":matched.entitlement_id,"subscription":subscription}),
        }))
    }
}

#[async_trait]
impl PaymentProvider for RevenueCat {
    fn provider_name(&self) -> &'static str {
        "revenuecat"
    }

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Receipt
    }

    fn notification_authentication(&self) -> NotificationAuthentication {
        NotificationAuthentication::SignedWebhook
    }

    async fn verify_notification(
        &self,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        let Some(webhook) = &self.webhook else {
            return Err(PaymentError::NotConfigured(ConfigNotConfigured::new(
                "REVENUECAT_WEBHOOK_SIGNING_SECRET",
                Some("RevenueCat webhook authentication"),
            )));
        };
        webhook.verify_payment_notification(headers, body, Utc::now())
    }

    async fn verify_receipt(
        &self,
        subscriber: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        self.verify(subscriber, product, None).await
    }

    async fn verify_receipt_for(
        &self,
        user: Uuid,
        subscriber: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        self.verify(subscriber, product, Some(user)).await
    }
}

#[derive(Deserialize)]
struct SubscriberResponse {
    subscriber: Subscriber,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Subscriber {
    #[serde(default)]
    pub original_app_user_id: Option<String>,
    #[serde(default)]
    pub first_seen: Option<String>,
    #[serde(default)]
    pub management_url: Option<String>,
    #[serde(default)]
    pub original_purchase_date: Option<String>,
    #[serde(default)]
    pub subscriptions: IndexMap<String, Subscription>,
    #[serde(default)]
    pub non_subscriptions: IndexMap<String, Vec<NonSubscription>>,
    #[serde(default)]
    pub entitlements: IndexMap<String, Entitlement>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Entitlement {
    pub product_identifier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grace_period_expires_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purchase_date: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct NonSubscription {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purchase_date: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_sandbox: Option<bool>,
}

pub struct SubscriptionMatch<'a> {
    pub product_id: &'a str,
    pub entitlement_id: Option<&'a str>,
    pub subscription: &'a Subscription,
}

impl Subscriber {
    pub fn find_subscription<'a>(&'a self, id: &'a str) -> Option<SubscriptionMatch<'a>> {
        if let Some(entitlement) = self.entitlements.get(id) {
            let product_id = &entitlement.product_identifier;
            return Some(SubscriptionMatch {
                product_id,
                entitlement_id: Some(id),
                subscription: self.subscriptions.get(product_id)?,
            });
        }
        self.by_product(id)
    }

    pub fn latest_subscription(&self) -> Option<SubscriptionMatch<'_>> {
        self.subscriptions
            .iter()
            .filter_map(|(id, sub)| sub.effective_expiry().map(|expiry| (id, expiry)))
            .fold(None, |latest, candidate| match latest {
                Some((_, latest_expiry)) if latest_expiry >= candidate.1 => latest,
                _ => Some(candidate),
            })
            .and_then(|(product, _)| self.by_product(product))
    }

    fn by_product<'a>(&'a self, product_id: &'a str) -> Option<SubscriptionMatch<'a>> {
        let subscription = self.subscriptions.get(product_id)?;
        let entitlement_id = self.entitlements.iter().find_map(|(id, entitlement)| {
            (entitlement.product_identifier == product_id).then_some(id.as_str())
        });
        Some(SubscriptionMatch {
            product_id,
            entitlement_id,
            subscription,
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Subscription {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grace_period_expires_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refunded_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsubscribe_detected_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_resume_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_issues_detected_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub period_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purchase_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_sandbox: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store_transaction_id: Option<Value>,
    #[serde(flatten)]
    pub metadata: Map<String, Value>,
}

impl Subscription {
    pub fn effective_expiry(&self) -> Option<DateTime<Utc>> {
        [
            date(self.expires_date.as_deref()),
            date(self.grace_period_expires_date.as_deref()),
        ]
        .into_iter()
        .flatten()
        .max()
    }

    pub fn transaction_id(&self) -> Option<String> {
        match self.store_transaction_id.as_ref()? {
            Value::String(value) if !value.is_empty() => Some(value.clone()),
            Value::Number(value) => Some(value.to_string()),
            _ => None,
        }
    }

    pub fn is_active(&self, now: DateTime<Utc>) -> bool {
        !nonempty(self.refunded_at.as_deref())
            && self.effective_expiry().is_some_and(|expiry| expiry > now)
    }

    pub fn will_renew(&self) -> bool {
        !nonempty(self.refunded_at.as_deref()) && !nonempty(self.unsubscribe_detected_at.as_deref())
    }

    pub fn status(&self, now: DateTime<Utc>) -> SubscriptionStatus {
        if nonempty(self.refunded_at.as_deref()) {
            SubscriptionStatus::Canceled
        } else if !self.is_active(now) {
            SubscriptionStatus::Expired
        } else if nonempty(self.auto_resume_date.as_deref()) {
            SubscriptionStatus::Paused
        } else if nonempty(self.billing_issues_detected_at.as_deref()) {
            SubscriptionStatus::PastDue
        } else if self
            .period_type
            .as_deref()
            .is_some_and(|period| period.eq_ignore_ascii_case("trial"))
        {
            SubscriptionStatus::Trialing
        } else {
            SubscriptionStatus::Active
        }
    }

    pub fn normalize(&self, product_id: &str, now: DateTime<Utc>) -> NormalizedSubscription {
        let status = self.status(now);
        NormalizedSubscription {
            provider: "revenuecat".into(),
            subscription_id: self.transaction_id().unwrap_or_else(|| product_id.into()),
            product_id: product_id.into(),
            status,
            is_active: status.is_active(),
            current_period_start: date(self.purchase_date.as_deref())
                .map(|date| date.timestamp_millis()),
            current_period_end: self.effective_expiry().map(|date| date.timestamp_millis()),
            will_renew: Some(self.will_renew()),
            canceled_at: date(self.refunded_at.as_deref())
                .or_else(|| date(self.unsubscribe_detected_at.as_deref()))
                .map(|date| date.timestamp_millis()),
            raw_data: value!(self),
        }
    }
}

fn nonempty(value: Option<&str>) -> bool {
    value.is_some_and(|value| !value.is_empty())
}

fn date(value: Option<&str>) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value?)
        .ok()
        .map(|date| date.to_utc())
}

pub(crate) fn stamp(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}
