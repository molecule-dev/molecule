use std::{
    num::{NonZeroU16, NonZeroU32},
    time::{Duration, Instant},
};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use http::{HeaderMap, HeaderValue, Method, header};
use molecule_api::{
    http::HttpError,
    payments::{
        BillingOperations, NotificationAuthentication, PaymentError, PaymentNotification,
        PaymentProvider, VerifiedSubscription,
    },
    secrets::{Definition, Definitions},
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, ai_transport::secure_endpoint, json, send,
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json as value};
use tokio::sync::Mutex;
use url::Url;
use uuid::Uuid;

use crate::billing::Billing;
use crate::{
    CheckoutContext, CheckoutSession, Link, Order, OrderInput, Plan, PlanInput, ProductType,
    RevisedSubscription, Subscription, model::timestamp,
};

const REQUEST_ID: &str = "paypal-request-id";

/// Default PayPal REST API host (sandbox).
pub const DEFAULT_BASE_URL: &str = "https://api-m.sandbox.paypal.com";

/// Register the secret definitions required by the PayPal payments bond.
pub fn register_secrets(definitions: &Definitions) {
    let mut client_id = Definition::required(
        "PAYPAL_CLIENT_ID",
        "PayPal REST app client ID — PayPal Developer Dashboard → Apps & Credentials → create (or select) a REST app in the Sandbox or Live tab; copy its Client ID.",
    );
    client_id.help_url = Some("https://developer.paypal.com/dashboard/applications/sandbox".into());
    client_id.example = Some("AXx...".into());
    definitions.register(client_id);

    let mut client_secret = Definition::required(
        "PAYPAL_CLIENT_SECRET",
        "PayPal REST app secret — PayPal Developer Dashboard → Apps & Credentials → your REST app; copy the Secret (shown under the Client ID).",
    );
    client_secret.help_url =
        Some("https://developer.paypal.com/dashboard/applications/sandbox".into());
    client_secret.example = Some("ELx...".into());
    definitions.register(client_secret);

    let mut base_url = Definition::required(
        "PAYPAL_BASE_URL",
        "PayPal API base URL — Defaults to the sandbox host (https://api-m.sandbox.paypal.com); set to https://api-m.paypal.com for live. Must match the environment your REST app credentials came from.",
    );
    base_url.required = false;
    base_url.example = Some(DEFAULT_BASE_URL.into());
    definitions.register(base_url);

    let mut webhook_id = Definition::required(
        "PAYPAL_WEBHOOK_ID",
        "PayPal webhook ID — PayPal Developer Dashboard → Apps & Credentials → your REST app → Add Webhook pointing at {apiUrl}/api/users/payment-notification/paypal, then copy its webhook ID. Required only for webhook signature verification.",
    );
    webhook_id.required = false;
    webhook_id.help_url =
        Some("https://developer.paypal.com/dashboard/applications/sandbox".into());
    webhook_id.example = Some("5WH...".into());
    definitions.register(webhook_id);
}

pub struct Config {
    pub base_url: String,
    pub timeout: Duration,
    pub webhook_id: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE_URL.into(),
            timeout: Duration::from_secs(30),
            webhook_id: None,
        }
    }
}

pub struct PayPal {
    base_url: String,
    client: ServiceClient,
    token_client: Option<ServiceClient>,
    token: Mutex<Option<Token>>,
    pub(crate) webhook_id: Option<String>,
    pub(crate) billing: Option<Billing>,
}

struct Token {
    header: HeaderValue,
    expires: Instant,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct ResourceId {
    id: String,
}

impl PayPal {
    pub fn new(
        client_id: Option<&str>,
        secret: Option<&str>,
        config: Config,
    ) -> Result<Self, PaymentError> {
        let normalized_base = config.base_url.trim_end_matches('/');
        let endpoint = Url::parse(normalized_base).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&endpoint) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let client = ServiceClient::new(endpoint.as_str(), None, config.timeout)?;
        let token_client = client_id
            .filter(|id| !id.trim().is_empty())
            .zip(secret.filter(|secret| !secret.trim().is_empty()))
            .map(|(id, secret)| {
                let basic = STANDARD.encode(format!("{id}:{secret}"));
                ServiceClient::new(
                    endpoint.as_str(),
                    Some((header::AUTHORIZATION, format!("Basic {basic}"))),
                    config.timeout,
                )
            })
            .transpose()?;
        Ok(Self {
            base_url: normalized_base.to_owned(),
            client,
            token_client,
            token: Mutex::default(),
            webhook_id: config.webhook_id.filter(|id| !id.is_empty()),
            billing: None,
        })
    }

    /// Return the configured PayPal API base URL with trailing slashes removed.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Register the secret definitions required by this provider.
    pub fn register_secrets(definitions: &Definitions) {
        register_secrets(definitions);
    }

    pub fn from_env() -> Result<Self, PaymentError> {
        Self::from_env_with(|key| std::env::var(key).ok())
    }

    /// Construct a PayPal provider from an arbitrary environment lookup function.
    pub fn from_env_with<F>(mut get: F) -> Result<Self, PaymentError>
    where
        F: FnMut(&str) -> Option<String>,
    {
        let config = Config::default();
        let client_id = get("PAYPAL_CLIENT_ID");
        let client_secret = get("PAYPAL_CLIENT_SECRET");
        let base_url = get("PAYPAL_BASE_URL")
            .filter(|url| !url.is_empty())
            .unwrap_or(config.base_url);
        let webhook_id = get("PAYPAL_WEBHOOK_ID");
        Self::new(
            client_id.as_deref(),
            client_secret.as_deref(),
            Config {
                base_url,
                webhook_id,
                ..config
            },
        )
    }

    async fn authorization(&self) -> Result<HeaderValue, PaymentError> {
        let client = self
            .token_client
            .as_ref()
            .ok_or(PaymentError::Unsupported)?;
        let mut cache = self.token.lock().await;
        if let Some(token) = cache
            .as_ref()
            .filter(|token| token.expires > Instant::now())
        {
            return Ok(token.header.clone());
        }
        let request = client
            .request(Method::POST, &["v1", "oauth2", "token"])?
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body("grant_type=client_credentials");
        let response: TokenResponse = json(accepted(send(request).await?)?).await?;
        if response.access_token.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        let mut header = HeaderValue::from_str(&format!("Bearer {}", response.access_token))
            .map_err(|_| HttpError::InvalidResponse)?;
        header.set_sensitive(true);
        let lifetime = Duration::from_secs(
            response
                .expires_in
                .unwrap_or(300)
                .min(86_400)
                .saturating_sub(60),
        );
        let expires = Instant::now() + lifetime;
        *cache = Some(Token {
            header: header.clone(),
            expires,
        });
        Ok(header)
    }

    pub(crate) async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &[&str],
        payload: Option<&Value>,
        request_id: Option<&str>,
    ) -> Result<T, PaymentError> {
        Ok(json(self.send(method, path, payload, request_id).await?).await?)
    }

    async fn send(
        &self,
        method: Method,
        path: &[&str],
        payload: Option<&Value>,
        request_id: Option<&str>,
    ) -> Result<Incoming, PaymentError> {
        let mut request = self
            .client
            .request(method, path)?
            .header(header::AUTHORIZATION, self.authorization().await?)
            .header(header::ACCEPT, "application/json");
        if let Some(id) = request_id.filter(|id| !id.is_empty()) {
            let value = HeaderValue::from_str(id).map_err(|_| PaymentError::InvalidInput)?;
            request = request.header(REQUEST_ID, value);
        }
        if let Some(payload) = payload {
            request = request.json(payload);
        }
        Ok(accepted(send(request).await?)?)
    }

    pub async fn create_product(
        &self,
        name: &str,
        description: Option<&str>,
        kind: ProductType,
    ) -> Result<String, PaymentError> {
        if name.trim().is_empty() {
            return Err(PaymentError::InvalidInput);
        }
        let mut payload = value!({"name":name,"type":kind,"category":"SOFTWARE"});
        if let Some(description) = description {
            payload["description"] = value!(description);
        }
        let product: ResourceId = self
            .request(
                Method::POST,
                &["v1", "catalogs", "products"],
                Some(&payload),
                None,
            )
            .await?;
        Ok(product.id)
    }

    pub async fn create_plan(&self, input: PlanInput<'_>) -> Result<String, PaymentError> {
        check_amount(input.price, input.currency.unwrap_or("USD"))?;
        let payload = value!({
            "product_id":input.product,
            "name":input.name,
            "billing_cycles":[{
                "frequency":{"interval_unit":input.interval,"interval_count":input.interval_count.unwrap_or(NonZeroU16::MIN)},
                "tenure_type":"REGULAR","sequence":1,"total_cycles":0,
                "pricing_scheme":{"fixed_price":{"value":input.price,"currency_code":input.currency.unwrap_or("USD")}}
            }],
            "payment_preferences":{"auto_bill_outstanding":true,"payment_failure_threshold":3}
        });
        let plan: ResourceId = self
            .request(
                Method::POST,
                &["v1", "billing", "plans"],
                Some(&payload),
                None,
            )
            .await?;
        Ok(plan.id)
    }

    pub async fn get_plan(&self, id: &str) -> Result<Plan, PaymentError> {
        self.request(Method::GET, &["v1", "billing", "plans", id], None, None)
            .await
    }

    pub async fn create_subscription(
        &self,
        plan: &str,
        context: CheckoutContext<'_>,
    ) -> Result<CheckoutSession, PaymentError> {
        self.create_subscription_with_quantity(plan, None, context)
            .await
    }

    /// Create a PayPal billing subscription with an optional seat/unit quantity (> 1).
    pub async fn create_subscription_with_quantity(
        &self,
        plan: &str,
        quantity: Option<NonZeroU32>,
        context: CheckoutContext<'_>,
    ) -> Result<CheckoutSession, PaymentError> {
        let mut payload = value!({"plan_id":plan,"application_context":checkout_context(&context, "SUBSCRIBE_NOW")?});
        if let Some(id) = context.custom_id.filter(|id| !id.is_empty()) {
            payload["custom_id"] = value!(id);
        }
        if let Some(qty) = quantity.filter(|qty| qty.get() > 1) {
            payload["quantity"] = value!(qty.to_string());
        }
        let value: Subscription = self
            .request(
                Method::POST,
                &["v1", "billing", "subscriptions"],
                Some(&payload),
                context.idempotency_key,
            )
            .await?;
        Ok(CheckoutSession {
            id: value.id,
            url: approval(&value.links),
        })
    }

    pub async fn get_subscription(&self, id: &str) -> Result<Subscription, PaymentError> {
        self.request(
            Method::GET,
            &["v1", "billing", "subscriptions", id],
            None,
            None,
        )
        .await
    }

    pub async fn cancel_subscription(
        &self,
        id: &str,
        reason: Option<&str>,
    ) -> Result<bool, PaymentError> {
        let payload = value!({"reason":reason.unwrap_or("Canceled by the subscriber")});
        self.send(
            Method::POST,
            &["v1", "billing", "subscriptions", id, "cancel"],
            Some(&payload),
            None,
        )
        .await?;
        Ok(true)
    }

    pub async fn revise_subscription(
        &self,
        id: &str,
        plan: &str,
    ) -> Result<RevisedSubscription, PaymentError> {
        let payload = value!({"plan_id":plan});
        let subscription: Subscription = self
            .request(
                Method::POST,
                &["v1", "billing", "subscriptions", id, "revise"],
                Some(&payload),
                None,
            )
            .await?;
        let approve_url = approval(&subscription.links);
        Ok(RevisedSubscription {
            subscription,
            approve_url,
        })
    }

    pub async fn create_order(
        &self,
        input: OrderInput<'_>,
    ) -> Result<CheckoutSession, PaymentError> {
        let currency = input.currency.unwrap_or("USD");
        check_amount(input.amount, currency)?;
        let mut unit = value!({"amount":{"currency_code":currency,"value":input.amount}});
        if let Some(id) = input.reference_id.filter(|id| !id.is_empty()) {
            unit["reference_id"] = value!(id);
        }
        if let Some(id) = input.context.custom_id.filter(|id| !id.is_empty()) {
            unit["custom_id"] = value!(id);
        }
        let payload = value!({"intent":"CAPTURE","purchase_units":[unit],"application_context":checkout_context(&input.context, "PAY_NOW")?});
        let order: Order = self
            .request(
                Method::POST,
                &["v2", "checkout", "orders"],
                Some(&payload),
                input.context.idempotency_key,
            )
            .await?;
        Ok(CheckoutSession {
            id: order.id,
            url: approval(&order.links),
        })
    }

    pub async fn get_order(&self, id: &str) -> Result<Order, PaymentError> {
        self.request(Method::GET, &["v2", "checkout", "orders", id], None, None)
            .await
    }

    /// Capture an explicitly authorized order; authenticated verification checks its ownership first.
    pub async fn capture_order(&self, id: &str) -> Result<Order, PaymentError> {
        self.request(
            Method::POST,
            &["v2", "checkout", "orders", id, "capture"],
            None,
            Some(id),
        )
        .await
    }

    async fn verify(
        &self,
        owner: Option<Uuid>,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        let response = if id.starts_with("I-") {
            self.verify_billing(owner, id).await
        } else {
            self.verify_order(owner, id).await
        };
        match response {
            Ok(value) => Ok(value),
            Err(error @ (PaymentError::Unsupported | PaymentError::OwnershipMismatch)) => {
                Err(error)
            }
            Err(_) => Ok(None),
        }
    }

    async fn verify_billing(
        &self,
        owner: Option<Uuid>,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        let subscription = self.get_subscription(id).await?;
        let reference = subscription
            .custom_id
            .as_deref()
            .and_then(|id| id.parse::<Uuid>().ok());
        require_owner(owner, reference)?;
        let expiry = subscription.expiry();
        if subscription.status != "ACTIVE" || expiry.is_some_and(|expiry| expiry <= Utc::now()) {
            return Ok(None);
        }
        let product = self
            .get_plan(&subscription.plan_id)
            .await
            .ok()
            .map(|plan| plan.product_id)
            .unwrap_or_else(|| subscription.plan_id.clone());
        let customer = subscription.subscriber.and_then(|payer| payer.payer_id);
        let mut data = value!({
            "customerId": customer,
            "planId": subscription.plan_id,
            "subscriptionId": subscription.id,
            "viaCheckoutSession": true,
            "clientReferenceId": reference
        });
        if let Some(custom_id) = subscription.custom_id.filter(|id| !id.is_empty()) {
            data["userId"] = value!(custom_id);
        }
        Ok(Some(VerifiedSubscription {
            product_id: product,
            price_id: Some(subscription.plan_id.clone()),
            transaction_id: Some(subscription.id.clone()),
            expires_at: expiry.map(timestamp),
            auto_renews: Some(true),
            data,
        }))
    }

    async fn verify_order(
        &self,
        owner: Option<Uuid>,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        let mut order = self.get_order(id).await?;
        if order.id != id {
            return Err(HttpError::InvalidResponse.into());
        }
        let reference = order_owner(&order);
        require_owner(owner, reference)?;
        let mut known_product = None;
        let mut known_customer = None;
        if order.status == "APPROVED" {
            // The server-owned reference must match before any request can move funds.
            if owner.is_none() {
                return Err(PaymentError::OwnershipMismatch);
            }
            let captured = self.capture_order(id).await?;
            if captured.id != order.id {
                return Err(HttpError::InvalidResponse.into());
            }
            if let Some(captured_owner) = order_owner(&captured) {
                require_owner(owner, Some(captured_owner))?;
            }
            known_product = order
                .purchase_units
                .into_iter()
                .next()
                .and_then(|unit| unit.reference_id);
            known_customer = order.payer.and_then(|payer| payer.payer_id);
            order = captured;
        }
        if order.status != "COMPLETED" {
            return Ok(None);
        }
        let Some(unit) = order.purchase_units.first() else {
            return Ok(None);
        };
        let Some(product) = unit
            .reference_id
            .as_ref()
            .or(known_product.as_ref())
            .filter(|id| !id.is_empty())
        else {
            return Ok(None);
        };
        let capture = unit
            .payments
            .as_ref()
            .and_then(|payments| payments.captures.first())
            .and_then(|capture| capture.id.clone())
            .unwrap_or_else(|| order.id.clone());
        let customer = order
            .payer
            .and_then(|payer| payer.payer_id)
            .or(known_customer);
        let mut data = value!({
            "customerId": customer,
            "orderId": order.id,
            "viaCheckoutSession": true,
            "clientReferenceId": reference
        });
        if let Some(custom_id) = unit.custom_id.as_deref().filter(|id| !id.is_empty()) {
            data["userId"] = value!(custom_id);
        }
        Ok(Some(VerifiedSubscription {
            product_id: product.clone(),
            price_id: None,
            transaction_id: Some(capture),
            expires_at: None,
            auto_renews: Some(false),
            data,
        }))
    }
}

#[async_trait]
impl PaymentProvider for PayPal {
    fn provider_name(&self) -> &'static str {
        "paypal"
    }

    fn billing(&self) -> BillingOperations<'_> {
        self.billing
            .as_ref()
            .map_or_else(BillingOperations::default, |_| BillingOperations {
                checkout: Some(self),
                cancellation: Some(self),
                portal: None,
            })
    }

    fn notification_authentication(&self) -> NotificationAuthentication {
        NotificationAuthentication::SignedWebhook
    }

    async fn verify_notification(
        &self,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>, PaymentError> {
        self.verify_payment_notification(headers, body).await
    }

    async fn verify_subscription(
        &self,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        self.verify(None, id).await
    }

    async fn verify_subscription_for(
        &self,
        user: Uuid,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        self.verify(Some(user), id).await
    }
}

fn order_owner(order: &Order) -> Option<Uuid> {
    order
        .purchase_units
        .first()?
        .custom_id
        .as_deref()?
        .parse()
        .ok()
}

fn require_owner(wanted: Option<Uuid>, supplied: Option<Uuid>) -> Result<(), PaymentError> {
    if wanted.is_some() && wanted != supplied {
        return Err(PaymentError::OwnershipMismatch);
    }
    Ok(())
}

fn check_amount(amount: &str, currency: &str) -> Result<(), PaymentError> {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|value| value.is_ascii_digit());
    let (integer, fraction) = amount
        .split_once('.')
        .map_or((amount, None), |(integer, fraction)| {
            (integer, Some(fraction))
        });
    if !digits(integer)
        || fraction.is_some_and(|fraction| !digits(fraction))
        || currency.len() != 3
        || !currency.bytes().all(|value| value.is_ascii_uppercase())
    {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}

fn checkout_context(context: &CheckoutContext<'_>, action: &str) -> Result<Value, PaymentError> {
    for input in [context.return_url, context.cancel_url] {
        let parsed = Url::parse(input).map_err(|_| PaymentError::InvalidInput)?;
        if !secure_endpoint(&parsed) || !parsed.username().is_empty() || parsed.password().is_some()
        {
            return Err(PaymentError::InvalidInput);
        }
    }
    Ok(
        value!({"return_url":context.return_url,"cancel_url":context.cancel_url,"user_action":action}),
    )
}

fn approval(links: &[Link]) -> Option<String> {
    links
        .iter()
        .filter(|link| link.rel == "approve")
        .find_map(|link| {
            let parsed = Url::parse(&link.href).ok()?;
            (parsed.scheme() == "https"
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.host_str().is_some_and(paypal_host))
            .then(|| link.href.clone())
        })
}

pub(crate) fn paypal_host(host: &str) -> bool {
    host == "paypal.com" || host.ends_with(".paypal.com")
}
