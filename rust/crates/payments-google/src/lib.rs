//! Google Play subscription and product checks with a scoped service-account grant.

mod notification;

use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use http::{HeaderMap, Method, StatusCode, header};
use molecule_api::{
    http::HttpError,
    jwt::{Algorithm, JwtProvider, SignOptions},
    payments::{
        NormalizedPurchase, NormalizedSubscription, PaymentError, PaymentNotification,
        PaymentProvider, RecurringReceipt, SubscriptionStatus, VerificationFlow,
        VerifiedSubscription,
    },
    secrets::{ConfigNotConfigured, Definition, Definitions},
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, ai_transport::secure_endpoint, json, send,
};
use molecule_api_jwt_jsonwebtoken::JsonWebToken;
use serde::Deserialize;
use serde_json::{Value, json as value};
use tokio::sync::Mutex;
use url::{Url, form_urlencoded};

const SCOPE: &str = "https://www.googleapis.com/auth/androidpublisher";
const SERVICE_KEY_ENV: &str = "GOOGLE_API_SERVICE_KEY_OBJECT";
const PACKAGE_NAME_ENV: &str = "GOOGLE_PLAY_PACKAGE_NAME";

/// Register Google Play's required secret definitions with the application secrets registry.
pub fn register_secrets(definitions: &Definitions) {
    definitions.register_many([
        Definition {
            help_url: Some("https://console.cloud.google.com/iam-admin/serviceaccounts".to_owned()),
            example: Some("{\"type\":\"service_account\",...}".to_owned()),
            ..Definition::required(
                SERVICE_KEY_ENV,
                "Google service account key (JSON) — Create a service account with Android Publisher access in Google Cloud Console, create a JSON key, and paste the full JSON.",
            )
        },
        Definition {
            example: Some("com.example.app".to_owned()),
            ..Definition::required(
                PACKAGE_NAME_ENV,
                "Google Play package name — Your Android application ID as published on Google Play (used to verify purchases).",
            )
        },
    ]);
}

pub struct Config {
    pub service_key_json: String,
    pub package_name: String,
    pub token_endpoint: String,
    pub publisher_base: String,
    pub timeout: Duration,
}

impl Config {
    pub fn new(service_key_json: String, package_name: String) -> Self {
        Self {
            service_key_json,
            package_name,
            token_endpoint: "https://oauth2.googleapis.com/token".to_owned(),
            publisher_base:
                "https://androidpublisher.googleapis.com/androidpublisher/v3/applications"
                    .to_owned(),
            timeout: Duration::from_secs(12),
        }
    }
}

#[derive(Deserialize)]
struct ServiceKey {
    client_email: String,
    private_key: String,
    private_key_id: Option<String>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    token_type: String,
    expires_in: u64,
}

struct AccessToken {
    expires: Instant,
    header: header::HeaderValue,
}

pub struct GooglePlay {
    package: String,
    email: String,
    key_id: Option<String>,
    signer: JsonWebToken,
    token_url: Url,
    token_http: ServiceClient,
    publisher: ServiceClient,
    access: Mutex<Option<AccessToken>>,
}

impl GooglePlay {
    /// Register Google Play's required secret definitions with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    /// Build from `GOOGLE_API_SERVICE_KEY_OBJECT` and `GOOGLE_PLAY_PACKAGE_NAME`, surfacing
    /// `PaymentError::NotConfigured` when either required variable is unset.
    pub fn from_environment() -> Result<Self, PaymentError> {
        let key = std::env::var(SERVICE_KEY_ENV)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                PaymentError::NotConfigured(ConfigNotConfigured::new(
                    SERVICE_KEY_ENV,
                    Some("payments"),
                ))
            })?;
        let package = std::env::var(PACKAGE_NAME_ENV)
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                PaymentError::NotConfigured(ConfigNotConfigured::new(
                    PACKAGE_NAME_ENV,
                    Some("payments"),
                ))
            })?;
        Self::new(Config::new(key, package))
    }

    pub fn new(config: Config) -> Result<Self, PaymentError> {
        if config.service_key_json.len() > 32768 || !valid_package(&config.package_name) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let key: ServiceKey = serde_json::from_str(&config.service_key_json)
            .map_err(|_| HttpError::InvalidConfiguration)?;
        if key.client_email.len() > 320
            || !key.client_email.contains('@')
            || key
                .client_email
                .bytes()
                .any(|byte| byte.is_ascii_whitespace())
        {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let signer = JsonWebToken::rsa(Algorithm::RS256, Some(&key.private_key), None)
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let token_url = parse_endpoint(&config.token_endpoint)?;
        let publisher = parse_endpoint(&config.publisher_base)?;
        Ok(Self {
            package: config.package_name,
            email: key.client_email,
            key_id: key.private_key_id,
            signer,
            token_http: ServiceClient::new(token_url.as_str(), None, config.timeout)?,
            publisher: ServiceClient::new(publisher.as_str(), None, config.timeout)?,
            token_url,
            access: Mutex::default(),
        })
    }

    /// Obtain or refresh the scoped grant without exposing it to the caller.
    pub async fn authenticate(&self) -> Result<(), PaymentError> {
        self.authorization().await.map(|_| ())
    }

    async fn authorization(&self) -> Result<header::HeaderValue, PaymentError> {
        let mut access = self.access.lock().await;
        if let Some(current) = access
            .as_ref()
            .filter(|token| token.expires > Instant::now())
        {
            return Ok(current.header.clone());
        }
        let mut claims = serde_json::Map::new();
        claims.insert("scope".to_owned(), value!(SCOPE));
        let assertion = self
            .signer
            .sign(
                claims,
                SignOptions {
                    issuer: Some(self.email.clone()),
                    audience: Some(vec![self.token_url.to_string()]),
                    expires_in: Some(Duration::from_secs(1800)),
                    key_id: self.key_id.clone(),
                    ..SignOptions::default()
                },
            )
            .map_err(|_| HttpError::InvalidConfiguration)?;
        let form = form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
            .append_pair("assertion", &assertion)
            .finish();
        let request = self
            .token_http
            .request(Method::POST, &[])?
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form);
        let token: TokenResponse = json(accepted(send(request).await?)?).await?;
        if token.access_token.is_empty()
            || token.access_token.len() > 8192
            || !token.token_type.eq_ignore_ascii_case("Bearer")
            || token.expires_in == 0
        {
            return Err(HttpError::InvalidResponse.into());
        }
        let mut authorization: header::HeaderValue = format!("Bearer {}", token.access_token)
            .parse()
            .map_err(|_| HttpError::InvalidResponse)?;
        authorization.set_sensitive(true);
        let ttl = token.expires_in.min(3600).saturating_sub(30);
        *access = Some(AccessToken {
            expires: Instant::now() + Duration::from_secs(ttl),
            header: authorization.clone(),
        });
        Ok(authorization)
    }

    async fn call(
        &self,
        method: Method,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<Incoming, PaymentError> {
        let mut path = Vec::with_capacity(segments.len() + 1);
        path.push(self.package.as_str());
        path.extend_from_slice(segments);
        for retry in [false, true] {
            let authorization = self.authorization().await?;
            let request = self
                .publisher
                .request(method.clone(), &path)?
                .query(query)
                .header(header::AUTHORIZATION, authorization.clone());
            let response = if method == Method::POST {
                send(request.json(&value!({}))).await?
            } else {
                send(request).await?
            };
            if response.status() != StatusCode::UNAUTHORIZED || retry {
                return Ok(response);
            }
            let mut access = self.access.lock().await;
            if access
                .as_ref()
                .is_some_and(|current| current.header == authorization)
            {
                *access = None;
            }
        }
        Err(HttpError::Unavailable.into())
    }

    /// Check read permission for the configured application's subscription catalog.
    pub async fn verify_catalog_access(&self) -> Result<(), PaymentError> {
        accepted(
            self.call(Method::GET, &["subscriptions"], &[("pageSize", "1")])
                .await?,
        )?;
        Ok(())
    }

    pub async fn read_subscription(&self, receipt: &str) -> Result<Option<Value>, PaymentError> {
        validate_token(receipt)?;
        decode_view(
            self.call(
                Method::GET,
                &["purchases", "subscriptionsv2", "tokens", receipt],
                &[],
            )
            .await?,
        )
        .await
    }

    pub async fn read_product(
        &self,
        product: &str,
        receipt: &str,
    ) -> Result<Option<Value>, PaymentError> {
        validate_token(receipt)?;
        validate_product(product)?;
        decode_view(
            self.call(
                Method::GET,
                &["purchases", "products", product, "tokens", receipt],
                &[],
            )
            .await?,
        )
        .await
    }

    pub async fn acknowledge_subscription(
        &self,
        product: &str,
        receipt: &str,
    ) -> Result<(), PaymentError> {
        self.acknowledge("subscriptions", product, receipt).await
    }

    pub async fn acknowledge_product(
        &self,
        product: &str,
        receipt: &str,
    ) -> Result<(), PaymentError> {
        self.acknowledge("products", product, receipt).await
    }

    async fn acknowledge(
        &self,
        kind: &str,
        product: &str,
        receipt: &str,
    ) -> Result<(), PaymentError> {
        validate_token(receipt)?;
        validate_product(product)?;
        let operation = format!("{receipt}:acknowledge");
        accepted(
            self.call(
                Method::POST,
                &["purchases", kind, product, "tokens", &operation],
                &[],
            )
            .await?,
        )?;
        Ok(())
    }
}

async fn decode_view(response: Incoming) -> Result<Option<Value>, PaymentError> {
    if matches!(response.status().as_u16(), 400 | 404 | 410) {
        return Ok(None);
    }
    Ok(Some(json(accepted(response)?).await?))
}

#[async_trait]
impl PaymentProvider for GooglePlay {
    fn provider_name(&self) -> &'static str {
        "google"
    }

    fn verification_flow(&self) -> VerificationFlow {
        VerificationFlow::Receipt
    }

    fn recurring_receipt(
        &self,
        receipt: &str,
        purchase: &VerifiedSubscription,
    ) -> Option<RecurringReceipt> {
        purchase
            .transaction_id
            .as_deref()
            .map(|order| notification::recurring_receipt(order, receipt))
    }

    async fn verify_notification(
        &self,
        _headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        self.verify_rtdn(body).await
    }

    async fn verify_receipt(
        &self,
        receipt: &str,
        product: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        validate_product(product)?;
        let Some(mut data) = self.read_subscription(receipt).await? else {
            return Ok(None);
        };
        let Some(item) = subscription_item(&data, product) else {
            return Ok(None);
        };
        let expiry = item["expiryTime"].as_str();
        if !grants_entitlement(&data, expiry) {
            return Ok(None);
        }
        let Some(transaction_id) = order_id(&data, item).map(str::to_owned) else {
            return Ok(None);
        };
        let expires_at = expiry
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|at| at.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true));
        let auto_renews = item["autoRenewingPlan"]["autoRenewEnabled"].as_bool() == Some(true);
        data["customerId"] = value!(notification::purchase_fingerprint(receipt));
        let verified = VerifiedSubscription {
            product_id: product.to_owned(),
            price_id: None,
            transaction_id: Some(transaction_id),
            expires_at,
            auto_renews: Some(auto_renews),
            data,
        };
        if verified.data["acknowledgementState"].as_str()
            != Some("ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED")
        {
            let _ = self.acknowledge_subscription(product, receipt).await;
        }
        Ok(Some(verified))
    }

    async fn verify_purchase(
        &self,
        receipt: &str,
        product: &str,
    ) -> Result<Option<NormalizedPurchase>, PaymentError> {
        let Some(data) = self.read_product(product, receipt).await? else {
            return Ok(None);
        };
        let Some(order_id) = data["orderId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
        else {
            return Ok(None);
        };
        if data["purchaseState"].as_u64() != Some(0) {
            return Ok(None);
        }
        if data["acknowledgementState"].as_u64() != Some(1) {
            let _ = self.acknowledge_product(product, receipt).await;
        }
        let purchase_date = data["purchaseTimeMillis"]
            .as_i64()
            .or_else(|| data["purchaseTimeMillis"].as_str()?.parse().ok());
        Ok(Some(NormalizedPurchase {
            provider: "google".to_owned(),
            purchase_id: order_id,
            product_id: product.to_owned(),
            is_valid: true,
            purchase_date,
            raw_data: data,
        }))
    }
}

/// Returns whether a Google Play `SubscriptionPurchaseV2` state grants active access.
pub fn is_subscription_active(data: &Value) -> bool {
    matches!(
        data["subscriptionState"].as_str(),
        Some("SUBSCRIPTION_STATE_ACTIVE" | "SUBSCRIPTION_STATE_IN_GRACE_PERIOD")
    )
}

fn subscription_item<'a>(data: &'a Value, product: &str) -> Option<&'a Value> {
    data["lineItems"]
        .as_array()?
        .iter()
        .find(|item| item["productId"].as_str() == Some(product))
}

fn order_id<'a>(data: &'a Value, item: &'a Value) -> Option<&'a str> {
    item["latestSuccessfulOrderId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .or_else(|| data["latestOrderId"].as_str().filter(|id| !id.is_empty()))
}

fn grants_entitlement(data: &Value, expiry: Option<&str>) -> bool {
    matches!(
        data["subscriptionState"].as_str(),
        Some(
            "SUBSCRIPTION_STATE_ACTIVE"
                | "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
                | "SUBSCRIPTION_STATE_CANCELED"
        )
    ) && expiry.is_some_and(|value| {
        DateTime::parse_from_rfc3339(value).is_ok_and(|expires| expires > Utc::now())
    })
}

pub fn normalize_subscription(data: Value, product: &str) -> NormalizedSubscription {
    let status = match data["subscriptionState"].as_str() {
        Some("SUBSCRIPTION_STATE_ACTIVE" | "SUBSCRIPTION_STATE_IN_GRACE_PERIOD") => {
            SubscriptionStatus::Active
        }
        Some("SUBSCRIPTION_STATE_PENDING") => SubscriptionStatus::Pending,
        Some("SUBSCRIPTION_STATE_PAUSED") => SubscriptionStatus::Paused,
        Some("SUBSCRIPTION_STATE_ON_HOLD") => SubscriptionStatus::PastDue,
        Some("SUBSCRIPTION_STATE_CANCELED") => SubscriptionStatus::Canceled,
        Some("SUBSCRIPTION_STATE_EXPIRED") => SubscriptionStatus::Expired,
        _ => SubscriptionStatus::Unknown,
    };
    let item = subscription_item(&data, product).unwrap_or(&Value::Null);
    NormalizedSubscription {
        provider: "google".to_owned(),
        subscription_id: order_id(&data, item).unwrap_or_default().to_owned(),
        product_id: product.to_owned(),
        status,
        is_active: status.is_active(),
        current_period_start: millis(&data["startTime"]),
        current_period_end: millis(&item["expiryTime"]),
        will_renew: Some(
            item["autoRenewingPlan"]["autoRenewEnabled"]
                .as_bool()
                .unwrap_or_default(),
        ),
        canceled_at: millis(
            &data["canceledStateContext"]["userInitiatedCancellation"]["cancelTime"],
        ),
        raw_data: data,
    }
}

fn millis(date: &Value) -> Option<i64> {
    DateTime::parse_from_rfc3339(date.as_str()?)
        .ok()
        .map(|date| date.timestamp_millis())
}

fn parse_endpoint(value: &str) -> Result<Url, PaymentError> {
    let url = Url::parse(value).map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_endpoint(&url) || url.query().is_some() {
        return Err(HttpError::InvalidConfiguration.into());
    }
    Ok(url)
}

fn valid_package(value: &str) -> bool {
    value.len() <= 256
        && value.contains('.')
        && value.split('.').all(|part| {
            part.starts_with(|value: char| value.is_ascii_alphabetic())
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        })
}

fn validate_product(value: &str) -> Result<(), PaymentError> {
    if value.is_empty()
        || value.len() > 256
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_'))
        || matches!(value, "." | "..")
    {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}

fn validate_token(value: &str) -> Result<(), PaymentError> {
    if value.is_empty()
        || value.len() > 4096
        || value
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || byte.is_ascii_control() || byte == b':')
        || matches!(value, "." | "..")
    {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}
