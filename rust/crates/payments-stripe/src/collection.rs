//! Stripe invoice items for usage-based billing.

use std::{collections::BTreeMap, num::NonZeroU64};

use serde::{Deserialize, Serialize};

use crate::{Result, Stripe, fields, metadata, validate_currency, validate_id};

pub struct UsageOverage {
    pub customer_id: String,
    pub amount_cents: NonZeroU64,
    pub currency: Option<String>,
    pub price_id: String,
    pub subscription_id: Option<String>,
    pub description: Option<String>,
    pub metadata: BTreeMap<String, String>,
    /// Use a stable key for the customer, billing period and amount.
    pub idempotency_key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvoiceItem {
    pub id: String,
    #[serde(alias = "amount")]
    pub amount_cents: u64,
}

impl Stripe {
    /// Attach an explicitly authorized usage charge to a customer's upcoming invoice.
    pub async fn report_usage_overage(&self, mut options: UsageOverage) -> Result<InvoiceItem> {
        validate_id(&options.customer_id, "cus_")?;
        validate_id(&options.price_id, "price_")?;
        let currency = options.currency.unwrap_or_else(|| "usd".to_owned());
        validate_currency(&currency)?;
        let mut form = fields([
            ("customer", options.customer_id),
            ("amount", options.amount_cents.to_string()),
            ("currency", currency),
        ]);
        if let Some(subscription) = options.subscription_id {
            validate_id(&subscription, "sub_")?;
            form.push(("subscription".to_owned(), subscription));
        }
        if let Some(description) = options.description {
            form.push(("description".to_owned(), description));
        }
        options
            .metadata
            .insert("overagePriceId".to_owned(), options.price_id);
        form.extend(metadata(&options.metadata, false));
        let item: InvoiceItem = self
            .post(
                &["v1", "invoiceitems"],
                form,
                Some(&options.idempotency_key),
            )
            .await?;
        validate_id(&item.id, "ii_")?;
        Ok(item)
    }
}
