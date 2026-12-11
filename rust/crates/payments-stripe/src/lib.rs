//! Stripe checkout, subscriptions, stored cards, and verified webhook envelopes.

mod billing;
mod collection;
mod connect;
mod subscription;
mod webhook;

use std::collections::BTreeMap;
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use http::{HeaderValue, Method, header};
use molecule_api::http::HttpError;
use molecule_api::payments::{
    BillingOperations, NotificationAuthentication, PaymentAccountLookup, PaymentError,
    PaymentMethod, PaymentNotification, PaymentProvider, SetupIntent, SetupIntentParams,
    VerifiedSubscription,
};
use molecule_api::secrets::{ConfigNotConfigured, Definition, Definitions, SecretValue};
use molecule_api_http::{Incoming, ServiceClient, accepted, json, send};
use serde::{Deserialize, Serialize};
use serde_json::json as value;
use url::Url;
use uuid::Uuid;

pub use billing::{BillingAccounts, StripeAccount};
pub use collection::{ChargeOutcome, ChargeStatus, InvoiceItem, OffSessionCharge, UsageOverage};
pub use connect::{
    AccountLink, AccountLinkType, AccountStatus, BusinessProfile, ConnectEventType,
    ConnectWebhookEvent, ConnectedAccount, ConnectedAccountType, CreateAccountLink,
    CreateConnectedAccount, CreatePayout, CreateTransfer, Payout, PayoutMethod, Transfer,
    verify_connect_webhook,
};
pub use subscription::{
    Price, ProrationBehavior, Subscription, SubscriptionItem, SubscriptionItems,
    SubscriptionPaymentBehavior, SubscriptionUpdate, UpdatedItem, status,
};
pub use webhook::{
    SubscriptionWebhookDetails, SubscriptionWebhookEvent, WebhookData, WebhookEvent,
    verify_subscription_webhook, verify_webhook,
};

/// Default Stripe REST API origin.
pub const DEFAULT_ORIGIN: &str = "https://api.stripe.com";
const TIMEOUT: Duration = Duration::from_secs(15);
type Fields = Vec<(String, String)>;
type Result<T> = std::result::Result<T, PaymentError>;

/// A checked Stripe transport with credentials pinned to its API origin.
pub struct Stripe {
    client: ServiceClient,
    billing: Option<billing::Config>,
    webhook_secret: Option<SecretValue>,
    connect_webhook_secret: Option<SecretValue>,
}

/// Saved card details returned by Stripe, including the owning customer ID when attached.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedCard {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub customer_id: Option<String>,
    pub brand: String,
    pub last4: String,
    pub exp_month: u8,
    pub exp_year: u16,
}

/// Fields required for a subscription checkout session.
pub struct CheckoutOptions {
    pub price_id: String,
    pub quantity: NonZeroU32,
    pub success_url: Url,
    pub cancel_url: Url,
    pub customer_id: Option<String>,
    pub client_reference_id: String,
    pub metadata: BTreeMap<String, String>,
    pub idempotency_key: Option<String>,
}

/// Identifiers and redirect for a Stripe Checkout session.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutSession {
    pub id: String,
    pub url: Option<String>,
    pub subscription: Option<String>,
    pub client_reference_id: Option<String>,
}

/// A session for managing billing through Stripe's customer portal.
#[derive(Debug, Deserialize, Serialize)]
pub struct PortalSession {
    pub id: String,
    pub url: String,
}

impl Stripe {
    /// Register Stripe's required secret definitions with the application secrets registry.
    pub fn register_secrets(definitions: &Definitions) {
        let mut api_key = Definition::required(
            "STRIPE_SECRET_KEY",
            "Stripe secret key — Stripe Dashboard -> Developers -> API keys; use the sk_test_ key in test mode, sk_live_ in production.",
        );
        api_key.help_url = Some("https://dashboard.stripe.com/apikeys".into());
        api_key.example = Some("sk_test_...".into());

        let mut webhook_secret = Definition::required(
            "STRIPE_WEBHOOK_SECRET",
            "Stripe webhook signing secret — Stripe Dashboard -> Developers -> Webhooks -> Add endpoint pointing at {apiUrl}/api/users/payment-notification/stripe, then copy its signing secret.",
        );
        webhook_secret.help_url = Some("https://dashboard.stripe.com/webhooks".into());
        webhook_secret.example = Some("whsec_...".into());

        definitions.register_many([api_key, webhook_secret]);
    }

    /// Configure Stripe with an explicit secret key and its standard API origin.
    pub fn new(key: &str) -> Result<Self> {
        Self::with_endpoint(key, DEFAULT_ORIGIN)
    }

    /// Read the configured Stripe secret key from the process environment.
    ///
    /// Returns `PaymentError::NotConfigured` when `STRIPE_SECRET_KEY` is unset or blank so
    /// callers can surface an actionable 503 instead of a generic failure.
    pub fn from_env() -> Result<Self> {
        let key = std::env::var("STRIPE_SECRET_KEY")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| {
                PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "STRIPE_SECRET_KEY",
                    Some("payments"),
                ))
            })?;
        let mut provider = Self::new(&key)?;
        if let Ok(secret) = std::env::var("STRIPE_WEBHOOK_SECRET")
            && !secret.trim().is_empty()
        {
            provider = provider.with_webhook_secret(SecretValue::new(secret))?;
        }
        if let Ok(secret) = std::env::var("STRIPE_CONNECT_WEBHOOK_SECRET")
            && !secret.trim().is_empty()
        {
            provider = provider.with_connect_webhook_secret(SecretValue::new(secret))?;
        }
        Ok(provider)
    }

    /// Override the service origin, with HTTP accepted only on loopback for tests.
    pub fn with_endpoint(key: &str, endpoint: &str) -> Result<Self> {
        let endpoint = Url::parse(endpoint).map_err(|_| HttpError::InvalidConfiguration)?;
        let local = matches!(
            endpoint.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]")
        );
        if !(endpoint.scheme() == "https" || local && endpoint.scheme() == "http")
            || key.trim().is_empty()
            || key.bytes().any(|byte| byte.is_ascii_whitespace())
        {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self {
            client: ServiceClient::new(
                endpoint.as_str(),
                Some((header::AUTHORIZATION, format!("Bearer {key}"))),
                TIMEOUT,
            )?,
            billing: None,
            webhook_secret: None,
            connect_webhook_secret: None,
        })
    }

    /// Enable signed Stripe notifications using the endpoint's signing secret.
    pub fn with_webhook_secret(mut self, secret: SecretValue) -> Result<Self> {
        if secret.expose().trim().is_empty() {
            return Err(HttpError::InvalidConfiguration.into());
        }
        self.webhook_secret = Some(secret);
        Ok(self)
    }

    /// Configure a separate Stripe Connect webhook signing secret (preferred by
    /// [`Self::process_connect_webhook`] over the standard webhook secret).
    pub fn with_connect_webhook_secret(mut self, secret: SecretValue) -> Result<Self> {
        if secret.expose().trim().is_empty() {
            return Err(HttpError::InvalidConfiguration.into());
        }
        self.connect_webhook_secret = Some(secret);
        Ok(self)
    }

    /// Verify and normalize a Stripe Connect webhook request from HTTP headers and raw bytes.
    ///
    /// Prefers the configured Connect webhook secret and falls back to the standard webhook
    /// secret. Returns `PaymentError::NotConfigured` if neither secret is configured.
    pub fn process_connect_webhook(
        &self,
        headers: &http::HeaderMap,
        body: &[u8],
    ) -> Result<ConnectWebhookEvent> {
        let signature = headers
            .get("stripe-signature")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .ok_or(PaymentError::InvalidSignature)?;
        let secret = self
            .connect_webhook_secret
            .as_ref()
            .or(self.webhook_secret.as_ref())
            .ok_or_else(|| {
                PaymentError::NotConfigured(ConfigNotConfigured::new(
                    "STRIPE_WEBHOOK_SECRET",
                    Some("payment webhook verification"),
                ))
            })?;
        let account = headers
            .get("stripe-account")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty());
        verify_connect_webhook(
            secret.expose().as_bytes(),
            body,
            signature,
            account,
            chrono::Utc::now().timestamp(),
            Duration::from_secs(300),
        )
    }

    /// Retrieve a saved Stripe card payment method, including its attached customer ID when present.
    pub async fn retrieve_payment_method(&self, id: &str) -> Result<Option<SavedCard>> {
        validate_id(id, "pm_")?;
        let result: MethodWire = match self.get(&["v1", "payment_methods", id], &[]).await {
            Ok(method) => method,
            Err(PaymentError::Transport(HttpError::Rejected(404))) => return Ok(None),
            Err(error) => return Err(error),
        };
        Ok(result.card.map(|card| SavedCard {
            id: result.id,
            customer_id: result
                .customer
                .map(|customer| customer.as_str().to_owned())
                .filter(|customer| !customer.is_empty()),
            brand: card.brand,
            last4: card.last4,
            exp_month: card.exp_month,
            exp_year: card.exp_year,
        }))
    }

    /// Enable authenticated billing using the application's verified customer records.
    pub fn with_billing(
        mut self,
        accounts: Arc<dyn BillingAccounts>,
        origin: molecule_api::payments::AppOrigin,
        updated_path: Option<&str>,
        cancel_path: Option<&str>,
    ) -> Result<Self> {
        self.billing = Some(billing::Config::new(
            accounts,
            origin,
            updated_path,
            cancel_path,
        )?);
        Ok(self)
    }

    /// Connect billing to the shared verified payment records used by the app.
    pub fn with_payment_records(
        self,
        records: Arc<dyn PaymentAccountLookup>,
        origin: molecule_api::payments::AppOrigin,
        updated_path: Option<&str>,
        cancel_path: Option<&str>,
    ) -> Result<Self> {
        self.with_billing(
            Arc::new(billing::RecordedAccounts(records)),
            origin,
            updated_path,
            cancel_path,
        )
    }

    /// Create a recurring checkout session and copy its metadata onto the resulting subscription.
    pub async fn checkout(&self, options: CheckoutOptions) -> Result<CheckoutSession> {
        validate_id(&options.price_id, "price_")?;
        redirect(&options.success_url)?;
        redirect(&options.cancel_url)?;
        if options.client_reference_id.is_empty() {
            return Err(PaymentError::InvalidInput);
        }
        let mut fields = fields([
            ("mode", "subscription".to_owned()),
            ("payment_method_types[0]", "card".to_owned()),
            ("line_items[0][price]", options.price_id),
            ("line_items[0][quantity]", options.quantity.to_string()),
            ("success_url", options.success_url.to_string()),
            ("cancel_url", options.cancel_url.to_string()),
            ("client_reference_id", options.client_reference_id),
        ]);
        if let Some(customer) = options.customer_id {
            validate_id(&customer, "cus_")?;
            fields.push(("customer".to_owned(), customer));
        }
        fields.extend(metadata(&options.metadata, false));
        fields.extend(metadata(&options.metadata, true));
        let wire: CheckoutWire = self
            .post(
                &["v1", "checkout", "sessions"],
                fields,
                options.idempotency_key.as_deref(),
            )
            .await?;
        Ok(wire.into())
    }

    /// Fetch a checkout session and its associated subscription ID.
    pub async fn get_checkout(&self, id: &str) -> Result<CheckoutSession> {
        validate_id(id, "cs_")?;
        let wire: CheckoutWire = self.get(&["v1", "checkout", "sessions", id], &[]).await?;
        Ok(wire.into())
    }

    /// Read a subscription with line-item details, including price and product identifiers.
    pub async fn get_subscription(&self, id: &str) -> Result<Subscription> {
        validate_id(id, "sub_")?;
        self.get(&["v1", "subscriptions", id], &[("expand[]", "items.data")])
            .await
    }

    /// Immediately cancel the supplied subscription.
    pub async fn cancel_subscription(&self, id: &str) -> Result<Subscription> {
        validate_id(id, "sub_")?;
        self.delete(&["v1", "subscriptions", id]).await
    }

    /// Create a Stripe session for the application's verified customer ID.
    pub async fn portal(&self, customer: &str, return_url: Option<Url>) -> Result<PortalSession> {
        validate_id(customer, "cus_")?;
        let mut fields = fields([("customer", customer.to_owned())]);
        if let Some(return_url) = return_url {
            redirect(&return_url)?;
            fields.push(("return_url".to_owned(), return_url.to_string()));
        }
        self.post(&["v1", "billing_portal", "sessions"], fields, None)
            .await
    }

    /// Create a customer to associate with the application's billing account.
    pub async fn create_customer(
        &self,
        options: &BTreeMap<String, String>,
        key: Option<&str>,
    ) -> Result<String> {
        let result: Identified = self
            .post(&["v1", "customers"], metadata(options, false), key)
            .await?;
        validate_id(&result.id, "cus_")?;
        Ok(result.id)
    }

    /// Delete a specifically identified Stripe customer.
    pub async fn delete_customer(&self, id: &str) -> Result<bool> {
        validate_id(id, "cus_")?;
        let result: Deleted = self.delete(&["v1", "customers", id]).await?;
        Ok(result.deleted)
    }

    /// Cancel an uncompleted setup intent.
    pub async fn cancel_setup_intent(&self, id: &str) -> Result<()> {
        validate_id(id, "seti_")?;
        let _: Identified = self
            .post(&["v1", "setup_intents", id, "cancel"], Vec::new(), None)
            .await?;
        Ok(())
    }

    async fn get<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        query: &[(&str, &str)],
    ) -> Result<T> {
        let response = send(self.client.request(Method::GET, path)?.query(query)).await?;
        Ok(json(accepted(response)?).await?)
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        fields: Fields,
        key: Option<&str>,
    ) -> Result<T> {
        self.post_with_account(path, fields, key, None).await
    }

    async fn post_with_account<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        fields: Fields,
        key: Option<&str>,
        account: Option<&str>,
    ) -> Result<T> {
        let response = self.submit_form(path, fields, key, account).await?;
        Ok(json(accepted(response)?).await?)
    }

    async fn submit_form(
        &self,
        path: &[&str],
        fields: Fields,
        key: Option<&str>,
        account: Option<&str>,
    ) -> Result<Incoming> {
        let key = key
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if key.is_empty() || key.len() > 255 {
            return Err(PaymentError::InvalidInput);
        }
        let key = HeaderValue::from_str(&key).map_err(|_| PaymentError::InvalidInput)?;
        let form = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(fields)
            .finish();
        let mut request = self
            .client
            .request(Method::POST, path)?
            .header("idempotency-key", key)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form);
        if let Some(account) = account {
            validate_id(account, "acct_")?;
            let value = HeaderValue::from_str(account).map_err(|_| PaymentError::InvalidInput)?;
            request = request.header("stripe-account", value);
        }
        Ok(send(request).await?)
    }

    async fn delete<T: serde::de::DeserializeOwned>(&self, path: &[&str]) -> Result<T> {
        Ok(json(accepted(
            send(self.client.request(Method::DELETE, path)?).await?,
        )?)
        .await?)
    }
}

#[async_trait]
impl PaymentProvider for Stripe {
    fn provider_name(&self) -> &'static str {
        "stripe"
    }

    fn billing(&self) -> BillingOperations<'_> {
        if self.billing.is_none() {
            return BillingOperations::default();
        }
        BillingOperations {
            checkout: Some(self),
            cancellation: Some(self),
            portal: Some(self),
        }
    }

    fn notification_authentication(&self) -> NotificationAuthentication {
        NotificationAuthentication::SignedWebhook
    }

    async fn verify_notification(
        &self,
        headers: &http::HeaderMap,
        body: &[u8],
    ) -> Result<Option<PaymentNotification>> {
        let secret = self.webhook_secret.as_ref().ok_or_else(|| {
            PaymentError::NotConfigured(ConfigNotConfigured::new(
                "STRIPE_WEBHOOK_SECRET",
                Some("payment webhook verification"),
            ))
        })?;
        let signature = headers
            .get("stripe-signature")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .ok_or(PaymentError::InvalidSignature)?;
        webhook::payment_notification(
            secret.expose().as_bytes(),
            body,
            signature,
            chrono::Utc::now().timestamp(),
        )
    }

    async fn verify_subscription(&self, id: &str) -> Result<Option<VerifiedSubscription>> {
        let checkout = if id.starts_with("cs_") {
            match self.get_checkout(id).await {
                Ok(checkout) => Some(checkout),
                Err(PaymentError::Transport(HttpError::Rejected(404))) => return Ok(None),
                Err(error) => return Err(error),
            }
        } else {
            None
        };
        let subscription = match checkout.as_ref() {
            Some(checkout) => match checkout.subscription.as_deref() {
                Some(id) => id,
                None => return Ok(None),
            },
            None => id,
        };
        let result = match self.get_subscription(subscription).await {
            Ok(result) => result,
            Err(PaymentError::Transport(HttpError::Rejected(404))) => return Ok(None),
            Err(error) => return Err(error),
        };
        let Some(mut verified) = result.verify(chrono::Utc::now()) else {
            return Ok(None);
        };
        verified.data = value!({
            "customerId":result.customer_id(),
            "viaCheckoutSession":checkout.is_some(),
            "clientReferenceId":checkout.as_ref().and_then(|session| session.client_reference_id.as_deref()),
        });
        Ok(Some(verified))
    }

    async fn setup_intent(&self, options: SetupIntentParams) -> Result<SetupIntent> {
        let key = options
            .idempotency_key
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if key.is_empty() || key.len() > 245 {
            return Err(PaymentError::InvalidInput);
        }
        let customer = if let Some(customer) = options.customer_id {
            validate_id(&customer, "cus_")?;
            customer
        } else {
            self.create_customer(&options.metadata, Some(&format!("{key}:customer")))
                .await?
        };
        let mut fields = fields([
            ("customer", customer.clone()),
            ("payment_method_types[0]", "card".to_owned()),
            ("usage", "off_session".to_owned()),
        ]);
        fields.extend(metadata(&options.metadata, false));
        let wire: SetupWire = self
            .post(&["v1", "setup_intents"], fields, Some(&key))
            .await?;
        let secret = wire
            .client_secret
            .filter(|value| !value.is_empty())
            .ok_or(HttpError::InvalidResponse)?;
        if wire
            .customer
            .as_ref()
            .is_some_and(|id| id.as_str() != customer)
        {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(SetupIntent {
            id: wire.id,
            client_secret: secret,
            customer_id: customer,
        })
    }

    async fn payment_method(&self, id: &str) -> Result<Option<PaymentMethod>> {
        Ok(self
            .retrieve_payment_method(id)
            .await?
            .map(|card| PaymentMethod {
                id: card.id,
                brand: card.brand,
                last4: card.last4,
                exp_month: card.exp_month,
                exp_year: card.exp_year,
                customer_id: card.customer_id,
            }))
    }

    async fn detach_payment_method(&self, id: &str) -> Result<bool> {
        validate_id(id, "pm_")?;
        let result: Result<Identified> = self
            .post(&["v1", "payment_methods", id, "detach"], Vec::new(), None)
            .await;
        match result {
            Ok(_) => Ok(true),
            Err(PaymentError::Transport(HttpError::Rejected(404))) => Ok(false),
            Err(error) => Err(error),
        }
    }
}

fn validate_id(id: &str, prefix: &str) -> Result<()> {
    if id.len() <= prefix.len()
        || id.len() > 128
        || !id.starts_with(prefix)
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
    {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}

fn validate_currency(value: &str) -> Result<()> {
    if value.len() != 3 || !value.bytes().all(|byte| byte.is_ascii_lowercase()) {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}

fn redirect(url: &Url) -> Result<()> {
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(PaymentError::InvalidInput);
    }
    Ok(())
}

fn fields<const N: usize>(entries: [(&str, String); N]) -> Fields {
    entries
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value))
        .collect()
}

fn metadata(values: &BTreeMap<String, String>, subscription: bool) -> Fields {
    values
        .iter()
        .map(|(key, value)| {
            let name = if subscription {
                format!("subscription_data[metadata][{key}]")
            } else {
                format!("metadata[{key}]")
            };
            (name, value.clone())
        })
        .collect()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
enum Id {
    Text(String),
    Expanded { id: String },
}

impl Id {
    fn as_str(&self) -> &str {
        match self {
            Self::Text(id) | Self::Expanded { id } => id,
        }
    }
}

#[derive(Deserialize)]
struct CheckoutWire {
    id: String,
    url: Option<String>,
    subscription: Option<Id>,
    client_reference_id: Option<String>,
}

impl From<CheckoutWire> for CheckoutSession {
    fn from(wire: CheckoutWire) -> Self {
        Self {
            id: wire.id,
            url: wire.url,
            subscription: wire.subscription.as_ref().map(|id| id.as_str().to_owned()),
            client_reference_id: wire.client_reference_id,
        }
    }
}

#[derive(Deserialize)]
struct Identified {
    id: String,
}

#[derive(Deserialize)]
struct Deleted {
    deleted: bool,
}

#[derive(Deserialize)]
struct SetupWire {
    id: String,
    client_secret: Option<String>,
    customer: Option<Id>,
}

#[derive(Deserialize)]
struct MethodWire {
    id: String,
    customer: Option<Id>,
    card: Option<Card>,
}

#[derive(Deserialize)]
struct Card {
    brand: String,
    last4: String,
    exp_month: u8,
    exp_year: u16,
}
