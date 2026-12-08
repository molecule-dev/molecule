//! An isolated, network-free payment provider for development and conformance tests.

mod cards;
mod webhook;

use std::{
    collections::BTreeMap,
    num::NonZeroU32,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Datelike, Days, Months, SecondsFormat, TimeDelta, Utc};
use molecule_api::payments::{
    AppOrigin, BillingCancellation, BillingCheckout, BillingOperations, BillingPortal,
    PaymentError, PaymentMethod, PaymentProvider, PortalSession, SetupIntent, SetupIntentParams,
    SubscriptionChange, SubscriptionStatus, UpdatedSubscription, VerifiedSubscription,
};
use molecule_api::secrets::SecretValue;
use serde_json::json;
use uuid::Uuid;

pub use cards::Card;
pub use webhook::{
    SignedWebhook, WebhookDelivery, WebhookEvent, WebhookSource, WebhookSubscription,
};

const REUSE_WINDOW: TimeDelta = TimeDelta::minutes(5);
const SESSION_PLACEHOLDER: &str = "{CHECKOUT_SESSION_ID}";

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Interval {
    Day,
    Week,
    #[default]
    Month,
    Year,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Price {
    pub product_id: String,
    pub interval: Interval,
    pub unit_amount: Option<u64>,
    pub currency: String,
}

pub struct Config {
    pub provider_name: &'static str,
    pub origin: AppOrigin,
    pub catalog: BTreeMap<String, Price>,
    pub strict_catalog: bool,
    pub auto_complete_checkout: bool,
    pub clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    pub webhook_secret: Option<SecretValue>,
    pub webhook_tolerance: Duration,
}

impl Config {
    pub fn new(origin: AppOrigin) -> Self {
        Self {
            provider_name: "stripe",
            origin,
            catalog: BTreeMap::new(),
            strict_catalog: false,
            auto_complete_checkout: true,
            clock: Arc::new(Utc::now),
            webhook_secret: None,
            webhook_tolerance: Duration::from_secs(300),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CheckoutState {
    Open,
    Complete,
    Expired,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Checkout {
    pub id: String,
    pub user: Uuid,
    pub customer_id: String,
    pub price_id: String,
    pub product_id: String,
    pub quantity: NonZeroU32,
    pub state: CheckoutState,
    pub url: String,
    pub cancel_url: String,
    pub subscription_id: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Subscription {
    pub id: String,
    pub user: Uuid,
    pub customer_id: String,
    pub price_id: String,
    pub product_id: String,
    pub quantity: NonZeroU32,
    pub status: SubscriptionStatus,
    pub period_start: DateTime<Utc>,
    pub period_end: DateTime<Utc>,
    pub cancel_at_period_end: bool,
    pub canceled_at: Option<DateTime<Utc>>,
}

impl Subscription {
    fn settle(&mut self, now: DateTime<Utc>) {
        if self.cancel_at_period_end
            && self.status != SubscriptionStatus::Canceled
            && now >= self.period_end
        {
            self.status = SubscriptionStatus::Canceled;
            self.canceled_at = Some(self.period_end);
        }
    }

    fn expires_at(&self) -> String {
        self.period_end.to_rfc3339_opts(SecondsFormat::Millis, true)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refund {
    pub id: String,
    pub subscription_id: String,
    pub amount: Option<u64>,
    pub currency: String,
    pub reason: Option<String>,
    pub canceled_subscription: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Default)]
struct State {
    counters: BTreeMap<&'static str, u64>,
    customers: BTreeMap<Uuid, String>,
    checkouts: Vec<Checkout>,
    subscriptions: Vec<Subscription>,
    refunds: Vec<Refund>,
    cards: cards::CardLedger,
    webhook_deliveries: Vec<WebhookDelivery>,
}

impl State {
    fn id(&mut self, prefix: &'static str) -> String {
        let count = self.counters.entry(prefix).or_default();
        *count += 1;
        format!("{prefix}_capture_{count:06}")
    }

    fn customer(&mut self, user: Uuid) -> String {
        if let Some(id) = self.customers.get(&user) {
            return id.clone();
        }
        let id = self.id("cus");
        self.customers.insert(user, id.clone());
        id
    }

    fn latest(&mut self, user: Uuid, now: DateTime<Utc>) -> Option<&mut Subscription> {
        let subscription = self
            .subscriptions
            .iter_mut()
            .rfind(|value| value.user == user)?;
        subscription.settle(now);
        Some(subscription)
    }
}

/// A capture bond has its own ledger. Share the provider with `Arc` to reuse it.
pub struct Capture {
    config: Config,
    state: Mutex<State>,
}

impl Capture {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            state: Mutex::new(State::default()),
        }
    }

    fn state(&self) -> Result<MutexGuard<'_, State>, PaymentError> {
        self.state
            .lock()
            .map_err(|_| PaymentError::RecordsUnavailable)
    }

    pub fn checkouts(&self) -> Result<Vec<Checkout>, PaymentError> {
        Ok(self.state()?.checkouts.clone())
    }

    pub fn refunds(&self) -> Result<Vec<Refund>, PaymentError> {
        Ok(self.state()?.refunds.clone())
    }

    pub fn clear(&self) -> Result<(), PaymentError> {
        *self.state()? = State::default();
        Ok(())
    }

    pub fn change(
        &self,
        user: Uuid,
        price_id: &str,
        quantity: NonZeroU32,
    ) -> Result<SubscriptionChange, PaymentError> {
        let price = self.config.catalog.get(price_id);
        if price_id.is_empty() || (self.config.strict_catalog && price.is_none()) {
            return Err(PaymentError::InvalidInput);
        }
        let product_id = price.map_or(price_id, |price| price.product_id.as_str());
        let now = (self.config.clock)();
        let mut state = self.state()?;
        if let Some(subscription) = state.latest(user, now) {
            if subscription.status.is_active() {
                subscription.price_id = price_id.to_owned();
                subscription.product_id = product_id.to_owned();
                subscription.quantity = quantity;
                return Ok(SubscriptionChange::Updated {
                    subscription: Some(UpdatedSubscription {
                        expires_at: Some(subscription.expires_at()),
                        auto_renews: Some(!subscription.cancel_at_period_end),
                    }),
                });
            }
            if !matches!(
                subscription.status,
                SubscriptionStatus::Canceled | SubscriptionStatus::Expired
            ) {
                return Err(PaymentError::InvalidInput);
            }
        }
        if let Some(session) = state.checkouts.iter().find(|session| {
            session.state == CheckoutState::Open
                && session.user == user
                && session.price_id == price_id
                && session.quantity == quantity
                && now - session.created_at < REUSE_WINDOW
        }) {
            return Ok(SubscriptionChange::Checkout {
                url: session.url.clone(),
            });
        }
        let redirects = self
            .config
            .origin
            .checkout_urls(
                self.config.provider_name,
                Some(SESSION_PLACEHOLDER),
                None,
                None,
            )
            .map_err(|_| PaymentError::InvalidInput)?;
        let id = state.id("cs");
        let url = redirects.success_url.replace(SESSION_PLACEHOLDER, &id);
        let customer_id = state.customer(user);
        let mut session = Checkout {
            id,
            user,
            customer_id,
            price_id: price_id.to_owned(),
            product_id: product_id.to_owned(),
            quantity,
            state: CheckoutState::Open,
            url: url.clone(),
            cancel_url: redirects.cancel_url,
            subscription_id: None,
            created_at: now,
        };
        if self.config.auto_complete_checkout {
            self.complete(&mut state, &mut session, now)?;
        }
        state.checkouts.push(session);
        Ok(SubscriptionChange::Checkout { url })
    }

    pub fn complete_checkout(&self, id: &str, paid: bool) -> Result<Checkout, PaymentError> {
        let mut state = self.state()?;
        let index = state
            .checkouts
            .iter()
            .position(|session| session.id == id)
            .ok_or(PaymentError::InvalidInput)?;
        let mut session = state.checkouts[index].clone();
        if session.state != CheckoutState::Open {
            return Err(PaymentError::InvalidInput);
        }
        if paid {
            self.complete(&mut state, &mut session, (self.config.clock)())?;
        } else {
            session.state = CheckoutState::Expired;
        }
        state.checkouts[index] = session.clone();
        Ok(session)
    }

    fn complete(
        &self,
        state: &mut State,
        session: &mut Checkout,
        now: DateTime<Utc>,
    ) -> Result<(), PaymentError> {
        let period_start = seconds(now)?;
        let period_end = interval_end(period_start, self.interval(&session.price_id))?;
        let id = state.id("sub");
        state.subscriptions.push(Subscription {
            id: id.clone(),
            user: session.user,
            customer_id: session.customer_id.clone(),
            price_id: session.price_id.clone(),
            product_id: session.product_id.clone(),
            quantity: session.quantity,
            status: SubscriptionStatus::Active,
            period_start,
            period_end,
            cancel_at_period_end: false,
            canceled_at: None,
        });
        session.state = CheckoutState::Complete;
        session.subscription_id = Some(id);
        Ok(())
    }

    fn interval(&self, price_id: &str) -> Interval {
        self.config
            .catalog
            .get(price_id)
            .map_or(Interval::Month, |price| price.interval)
    }

    pub fn renew(&self, id: &str, paid: bool) -> Result<Subscription, PaymentError> {
        let now = (self.config.clock)();
        let mut state = self.state()?;
        let subscription = state
            .subscriptions
            .iter_mut()
            .find(|value| value.id == id)
            .ok_or(PaymentError::InvalidInput)?;
        subscription.settle(now);
        if matches!(
            subscription.status,
            SubscriptionStatus::Canceled | SubscriptionStatus::Expired
        ) || (!paid && !subscription.status.is_active())
        {
            return Err(PaymentError::InvalidInput);
        }
        let end = interval_end(
            subscription.period_end,
            self.interval(&subscription.price_id),
        )?;
        subscription.period_start = subscription.period_end;
        subscription.period_end = end;
        subscription.status = if paid {
            SubscriptionStatus::Active
        } else {
            SubscriptionStatus::PastDue
        };
        Ok(subscription.clone())
    }

    pub fn refund(
        &self,
        id: &str,
        amount: Option<u64>,
        reason: Option<String>,
        cancel: bool,
    ) -> Result<Refund, PaymentError> {
        let now = (self.config.clock)();
        let mut state = self.state()?;
        let subscription = state
            .subscriptions
            .iter_mut()
            .find(|value| value.id == id)
            .ok_or(PaymentError::InvalidInput)?;
        let price = self.config.catalog.get(&subscription.price_id);
        let amount = match (amount, price.and_then(|price| price.unit_amount)) {
            (None, Some(unit)) => Some(
                unit.checked_mul(u64::from(subscription.quantity.get()))
                    .ok_or(PaymentError::InvalidInput)?,
            ),
            (amount, _) => amount,
        };
        subscription.settle(now);
        if cancel && subscription.status != SubscriptionStatus::Canceled {
            subscription.status = SubscriptionStatus::Canceled;
            subscription.canceled_at = Some(seconds(now)?);
            subscription.cancel_at_period_end = false;
        }
        let refund = Refund {
            id: state.id("re"),
            subscription_id: id.to_owned(),
            amount,
            currency: price
                .map_or("usd", |price| price.currency.as_str())
                .to_owned(),
            reason,
            canceled_subscription: cancel,
            created_at: now,
        };
        state.refunds.push(refund.clone());
        Ok(refund)
    }
}

#[async_trait]
impl BillingCheckout for Capture {
    async fn checkout(
        &self,
        user: Uuid,
        product: &str,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.change(user, product, NonZeroU32::MIN)
    }
}

#[async_trait]
impl BillingCancellation for Capture {
    async fn cancel(&self, user: Uuid) -> Result<bool, PaymentError> {
        let mut state = self.state()?;
        let Some(subscription) = state.latest(user, (self.config.clock)()) else {
            return Ok(false);
        };
        if matches!(
            subscription.status,
            SubscriptionStatus::Canceled | SubscriptionStatus::Expired
        ) {
            return Ok(false);
        }
        subscription.cancel_at_period_end = true;
        Ok(true)
    }
}

#[async_trait]
impl BillingPortal for Capture {
    async fn portal(
        &self,
        user: Uuid,
        return_url: &str,
    ) -> Result<Option<PortalSession>, PaymentError> {
        let mut state = self.state()?;
        if !state.customers.contains_key(&user) {
            return Ok(None);
        }
        let url = self
            .config
            .origin
            .portal_url(None, Some(return_url), None)
            .map_err(|_| PaymentError::InvalidInput)?;
        Ok(Some(PortalSession {
            id: state.id("bps"),
            url,
        }))
    }
}

#[async_trait]
impl PaymentProvider for Capture {
    fn provider_name(&self) -> &'static str {
        self.config.provider_name
    }

    fn billing(&self) -> BillingOperations<'_> {
        BillingOperations {
            checkout: Some(self),
            cancellation: Some(self),
            portal: Some(self),
        }
    }

    async fn setup_intent(&self, options: SetupIntentParams) -> Result<SetupIntent, PaymentError> {
        self.create_setup_intent(options)
    }

    async fn payment_method(&self, method_id: &str) -> Result<Option<PaymentMethod>, PaymentError> {
        self.captured_payment_method(method_id)
    }

    async fn detach_payment_method(&self, method_id: &str) -> Result<bool, PaymentError> {
        self.detach_captured_method(method_id)
    }

    async fn verify_subscription(
        &self,
        id: &str,
    ) -> Result<Option<VerifiedSubscription>, PaymentError> {
        let mut state = self.state()?;
        let via_checkout = id.starts_with("cs_");
        let resolved = if via_checkout {
            let Some(resolved) = state
                .checkouts
                .iter()
                .find(|session| session.id == id)
                .and_then(|session| session.subscription_id.clone())
            else {
                return Ok(None);
            };
            resolved
        } else {
            id.to_owned()
        };
        let Some(subscription) = state
            .subscriptions
            .iter_mut()
            .find(|value| value.id == resolved)
        else {
            return Ok(None);
        };
        let now = (self.config.clock)();
        subscription.settle(now);
        if !subscription.status.is_active() || subscription.period_end <= now {
            return Ok(None);
        }
        Ok(Some(VerifiedSubscription {
            product_id: subscription.product_id.clone(),
            price_id: Some(subscription.price_id.clone()),
            transaction_id: Some(subscription.id.clone()),
            expires_at: Some(subscription.expires_at()),
            auto_renews: Some(!subscription.cancel_at_period_end),
            data: json!({"customerId":subscription.customer_id,"subscriptionId":subscription.id,"viaCheckoutSession":via_checkout}),
        }))
    }
}

fn seconds(now: DateTime<Utc>) -> Result<DateTime<Utc>, PaymentError> {
    DateTime::from_timestamp(now.timestamp(), 0).ok_or(PaymentError::InvalidInput)
}

fn interval_end(start: DateTime<Utc>, interval: Interval) -> Result<DateTime<Utc>, PaymentError> {
    let date = match interval {
        Interval::Day => start.checked_add_days(Days::new(1)),
        Interval::Week => start.checked_add_days(Days::new(7)),
        Interval::Month | Interval::Year => {
            let months = if interval == Interval::Month { 1 } else { 12 };
            // The TypeScript bond uses Date.setUTCMonth and preserves calendar overflow.
            start
                .with_day(1)
                .and_then(|first| first.checked_add_months(Months::new(months)))
                .and_then(|first| first.checked_add_days(Days::new(u64::from(start.day() - 1))))
        }
    };
    date.ok_or(PaymentError::InvalidInput)
}
