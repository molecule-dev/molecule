use std::{num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use chrono::Utc;
use molecule_api::payments::{
    AppOrigin, BillingCancellation, BillingCheckout, CustomerPayment, PaymentAccountLookup,
    PaymentError, SubscriptionChange, UpdatedSubscription,
};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{CheckoutContext, PayPal, Subscription, model::timestamp};

pub(crate) struct Billing {
    pub origin: AppOrigin,
    pub records: Arc<dyn PaymentAccountLookup>,
}

impl PayPal {
    pub fn with_billing(
        mut self,
        origin: AppOrigin,
        records: Arc<dyn PaymentAccountLookup>,
    ) -> Self {
        self.billing = Some(Billing { origin, records });
        self
    }

    async fn owned_billing_agreement(
        &self,
        records: &dyn PaymentAccountLookup,
        user: Uuid,
    ) -> Result<Option<Subscription>, PaymentError> {
        let Some(record) = records.lookup(user, "paypal").await? else {
            return Ok(None);
        };
        let Some(id) = agreement_id(&record) else {
            return Ok(None);
        };
        let subscription = self.get_subscription(id).await?;
        let owned = match subscription
            .custom_id
            .as_deref()
            .and_then(|id| id.parse::<Uuid>().ok())
        {
            Some(current) => current == user,
            None => {
                let stored = record.data["customerId"]
                    .as_str()
                    .filter(|id| !id.is_empty());
                let actual = subscription
                    .subscriber
                    .as_ref()
                    .and_then(|payer| payer.payer_id.as_deref());
                stored.is_some() && stored == actual
            }
        };
        if !owned || subscription.id != id {
            return Err(PaymentError::OwnershipMismatch);
        }
        Ok(Some(subscription))
    }
}

fn agreement_id(record: &CustomerPayment) -> Option<&str> {
    record.data["subscriptionId"]
        .as_str()
        .or(record.transaction.as_deref())
        .filter(|id| id.starts_with("I-"))
}

#[async_trait]
impl BillingCheckout for PayPal {
    async fn checkout(
        &self,
        user: Uuid,
        product: &str,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.checkout_with_quantity(user, product, NonZeroU32::MIN)
            .await
    }

    async fn checkout_quantity(
        &self,
        user: Uuid,
        product: &str,
        quantity: NonZeroU32,
    ) -> Result<SubscriptionChange, PaymentError> {
        self.checkout_with_quantity(user, product, quantity).await
    }
}

impl PayPal {
    async fn checkout_with_quantity(
        &self,
        user: Uuid,
        product: &str,
        quantity: NonZeroU32,
    ) -> Result<SubscriptionChange, PaymentError> {
        let billing = self.billing.as_ref().ok_or(PaymentError::Unsupported)?;
        if let Some(existing) = self
            .owned_billing_agreement(billing.records.as_ref(), user)
            .await?
        {
            if existing.plan_id == product {
                return Ok(SubscriptionChange::Unchanged);
            }
            let revision = self.revise_subscription(&existing.id, product).await?;
            return Ok(match revision.approve_url {
                Some(url) => SubscriptionChange::Checkout { url },
                None => SubscriptionChange::Updated {
                    subscription: Some(UpdatedSubscription {
                        expires_at: revision.subscription.expiry().map(timestamp),
                        auto_renews: Some(revision.subscription.status == "ACTIVE"),
                    }),
                },
            });
        }
        let returns = billing
            .origin
            .checkout_urls("paypal", None, None, None)
            .map_err(|_| PaymentError::InvalidInput)?;
        let user = user.to_string();
        let time_window = Utc::now().timestamp() / 300;
        let hash = Sha256::digest(format!(
            "checkout:{user}:{product}:{quantity}:{time_window}"
        ));
        let encoded = hex::encode(hash);
        let request_id = &encoded[..36];
        let session = self
            .create_subscription_with_quantity(
                product,
                Some(quantity),
                CheckoutContext {
                    return_url: &returns.success_url,
                    cancel_url: &returns.cancel_url,
                    custom_id: Some(&user),
                    idempotency_key: Some(request_id),
                },
            )
            .await?;
        Ok(session.url.map_or(SubscriptionChange::Unchanged, |url| {
            SubscriptionChange::Checkout { url }
        }))
    }
}

#[async_trait]
impl BillingCancellation for PayPal {
    async fn cancel(&self, user: Uuid) -> Result<bool, PaymentError> {
        let billing = self.billing.as_ref().ok_or(PaymentError::Unsupported)?;
        let Some(existing) = self
            .owned_billing_agreement(billing.records.as_ref(), user)
            .await?
        else {
            return Ok(false);
        };
        self.cancel_subscription(&existing.id, None).await
    }
}
