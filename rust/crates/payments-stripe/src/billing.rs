use std::collections::BTreeMap;
use std::num::NonZeroU32;
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::payments::{
    AppOrigin, BillingCancellation, BillingCheckout, BillingPortal, PaymentAccountLookup,
    PaymentError, PortalSession, SubscriptionChange, UpdatedSubscription,
};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::{
    CheckoutOptions, ProrationBehavior, Result, Stripe, Subscription, SubscriptionPaymentBehavior,
    SubscriptionUpdate, UpdatedItem, validate_id,
};

/// Stripe identifiers from the application's verified payment record for one user.
pub struct StripeAccount {
    pub customer_id: String,
    pub subscription_id: Option<String>,
}

/// Read provider IDs from trusted billing records keyed by the authenticated user.
#[async_trait]
pub trait BillingAccounts: Send + Sync {
    async fn lookup(&self, user: Uuid) -> Result<Option<StripeAccount>>;
}

pub(crate) struct RecordedAccounts(pub(crate) Arc<dyn PaymentAccountLookup>);

#[async_trait]
impl BillingAccounts for RecordedAccounts {
    async fn lookup(&self, user: Uuid) -> Result<Option<StripeAccount>> {
        let Some(record) = self.0.lookup(user, "stripe").await? else {
            return Ok(None);
        };
        let customer = record.data["customerId"]
            .as_str()
            .ok_or(PaymentError::RecordsUnavailable)?;
        let subscription = record.data["subscriptionId"].as_str().or(record
            .transaction
            .as_deref()
            .filter(|id| id.starts_with("sub_")));
        validate_id(customer, "cus_")?;
        if let Some(subscription) = subscription {
            validate_id(subscription, "sub_")?;
        }
        Ok(Some(StripeAccount {
            customer_id: customer.to_owned(),
            subscription_id: subscription.map(str::to_owned),
        }))
    }
}

pub(crate) struct Config {
    accounts: Arc<dyn BillingAccounts>,
    origin: AppOrigin,
    success_url: Url,
    cancel_url: Url,
}

impl Config {
    pub(crate) fn new(
        accounts: Arc<dyn BillingAccounts>,
        origin: AppOrigin,
        updated_path: Option<&str>,
        cancel_path: Option<&str>,
    ) -> Result<Self> {
        let redirects = origin
            .checkout_urls(
                "stripe",
                Some("{CHECKOUT_SESSION_ID}"),
                updated_path,
                cancel_path,
            )
            .map_err(|_| PaymentError::InvalidInput)?;
        Ok(Self {
            accounts,
            origin,
            success_url: Url::parse(&redirects.success_url)
                .map_err(|_| PaymentError::InvalidInput)?,
            cancel_url: Url::parse(&redirects.cancel_url)
                .map_err(|_| PaymentError::InvalidInput)?,
        })
    }
}

impl Stripe {
    fn config(&self) -> Result<&Config> {
        self.billing.as_ref().ok_or(PaymentError::Unsupported)
    }

    async fn owned_subscription(&self, account: &StripeAccount) -> Result<Option<Subscription>> {
        let Some(id) = account.subscription_id.as_deref() else {
            return Ok(None);
        };
        let subscription = self.get_subscription(id).await?;
        if subscription.id != id || subscription.customer_id() != Some(&account.customer_id) {
            return Err(PaymentError::InvalidInput);
        }
        Ok(Some(subscription))
    }

    async fn change_price(
        &self,
        subscription: &Subscription,
        price: &str,
        quantity: NonZeroU32,
    ) -> Result<SubscriptionChange> {
        let [item] = subscription.items.data.as_slice() else {
            return Ok(SubscriptionChange::Unchanged);
        };
        let changed = self
            .update_subscription(
                &subscription.id,
                SubscriptionUpdate {
                    items: vec![UpdatedItem {
                        id: item.id.clone(),
                        price_id: price.to_owned(),
                        quantity: Some(quantity.get()),
                    }],
                    proration: Some(ProrationBehavior::AlwaysInvoice),
                    payment: Some(SubscriptionPaymentBehavior::ErrorIfIncomplete),
                    ..SubscriptionUpdate::default()
                },
            )
            .await?;
        if changed.id != subscription.id || changed.customer_id() != subscription.customer_id() {
            return Err(PaymentError::InvalidInput);
        }
        let expires_at = changed
            .period_end()
            .and_then(|time| DateTime::from_timestamp(time, 0))
            .map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true));
        Ok(SubscriptionChange::Updated {
            subscription: Some(UpdatedSubscription {
                expires_at,
                auto_renews: Some(!changed.cancel_at_period_end),
            }),
        })
    }
}

#[async_trait]
impl BillingCheckout for Stripe {
    async fn checkout(&self, user: Uuid, product: &str) -> Result<SubscriptionChange> {
        self.checkout_quantity(user, product, NonZeroU32::MIN).await
    }

    async fn checkout_quantity(
        &self,
        user: Uuid,
        product: &str,
        quantity: NonZeroU32,
    ) -> Result<SubscriptionChange> {
        validate_id(product, "price_")?;
        let config = self.config()?;
        let account = config.accounts.lookup(user).await?;
        if let Some(account) = &account {
            if let Some(subscription) = self.owned_subscription(account).await? {
                match subscription.status.as_str() {
                    "active" | "trialing" => {
                        return self.change_price(&subscription, product, quantity).await;
                    }
                    "canceled" | "incomplete_expired" => {}
                    _ => return Ok(SubscriptionChange::Unchanged),
                }
            }
        }
        let user = user.to_string();
        let time_window = Utc::now().timestamp().div_euclid(300);
        let key = hex::encode(Sha256::digest(format!(
            "checkout:{user}:{product}:{quantity}:{time_window}"
        )));
        let session = self
            .checkout(CheckoutOptions {
                price_id: product.to_owned(),
                quantity,
                success_url: config.success_url.clone(),
                cancel_url: config.cancel_url.clone(),
                customer_id: account.map(|account| account.customer_id),
                client_reference_id: user.clone(),
                metadata: BTreeMap::from([("userId".to_owned(), user)]),
                idempotency_key: Some(key),
            })
            .await?;
        Ok(match session.url.filter(|url| !url.is_empty()) {
            Some(url) if !session.id.is_empty() => SubscriptionChange::Checkout { url },
            _ => SubscriptionChange::Unchanged,
        })
    }
}

#[async_trait]
impl BillingCancellation for Stripe {
    async fn cancel(&self, user: Uuid) -> Result<bool> {
        let Some(account) = self.config()?.accounts.lookup(user).await? else {
            return Ok(false);
        };
        let Some(subscription) = self.owned_subscription(&account).await? else {
            return Ok(false);
        };
        if matches!(
            subscription.status.as_str(),
            "canceled" | "incomplete_expired"
        ) {
            return Ok(false);
        }
        if subscription.cancel_at_period_end {
            return Ok(true);
        }
        let changed = self
            .update_subscription(
                &subscription.id,
                SubscriptionUpdate {
                    cancel_at_period_end: Some(true),
                    ..SubscriptionUpdate::default()
                },
            )
            .await?;
        Ok(changed.id == subscription.id
            && changed.customer_id() == Some(&account.customer_id)
            && changed.cancel_at_period_end)
    }
}

#[async_trait]
impl BillingPortal for Stripe {
    async fn portal(&self, user: Uuid, return_url: &str) -> Result<Option<PortalSession>> {
        let config = self.config()?;
        let Some(account) = config.accounts.lookup(user).await? else {
            return Ok(None);
        };
        let return_url = config
            .origin
            .portal_url(None, Some(return_url), None)
            .map_err(|_| PaymentError::InvalidInput)?;
        let return_url = Url::parse(&return_url).map_err(|_| PaymentError::InvalidInput)?;
        let session = self.portal(&account.customer_id, Some(return_url)).await?;
        Ok(Some(PortalSession {
            id: session.id,
            url: session.url,
        }))
    }
}
