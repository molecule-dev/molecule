//! Stripe invoice items and explicitly authorized saved-card collection.

use std::{collections::BTreeMap, num::NonZeroU64};

use molecule_api::http::HttpError;
use molecule_api_http::{accepted, json};
use serde::{Deserialize, Serialize};

use crate::{Id, Result, Stripe, fields, metadata, validate_currency, validate_id};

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

pub struct OffSessionCharge {
    pub customer_id: String,
    pub amount_cents: NonZeroU64,
    pub currency: Option<String>,
    pub payment_method_id: Option<String>,
    pub description: Option<String>,
    pub metadata: BTreeMap<String, String>,
    /// Use one stable key for each authorized charge and every retry.
    pub idempotency_key: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChargeStatus {
    Succeeded,
    RequiresAction,
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChargeOutcome {
    pub id: Option<String>,
    pub status: ChargeStatus,
    pub amount_cents: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decline_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure_message: Option<String>,
}

#[derive(Deserialize)]
struct CustomerPaymentSettings {
    #[serde(default)]
    deleted: bool,
    invoice_settings: Option<InvoiceSettings>,
}

#[derive(Deserialize)]
struct InvoiceSettings {
    default_payment_method: Option<Id>,
}

#[derive(Deserialize)]
struct PaymentMethods {
    data: Vec<IdentifiedMethod>,
}

#[derive(Deserialize)]
struct IdentifiedMethod {
    id: String,
}

#[derive(Deserialize)]
struct PaymentIntent {
    id: String,
    status: String,
    amount_received: Option<u64>,
    last_payment_error: Option<PaymentFailure>,
}

#[derive(Deserialize)]
struct PaymentFailure {
    message: Option<String>,
    decline_code: Option<String>,
}

#[derive(Deserialize)]
struct CardErrorEnvelope {
    error: CardError,
}

#[derive(Deserialize)]
struct CardError {
    #[serde(rename = "type")]
    kind: String,
    payment_intent: Option<PaymentIntent>,
    #[serde(flatten)]
    failure: PaymentFailure,
}

impl ChargeOutcome {
    fn failed(intent: Option<PaymentIntent>, failure: Option<PaymentFailure>) -> Result<Self> {
        if let Some(intent) = &intent {
            validate_id(&intent.id, "pi_")?;
        }
        let requires_action = intent
            .as_ref()
            .is_some_and(|intent| intent.status == "requires_action");
        let (failure_message, decline_code) = failure
            .map(|failure| (failure.message, failure.decline_code))
            .unwrap_or_default();
        Ok(Self {
            id: intent.map(|intent| intent.id),
            status: if requires_action {
                ChargeStatus::RequiresAction
            } else {
                ChargeStatus::Failed
            },
            amount_cents: 0,
            decline_code,
            failure_message,
        })
    }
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

    /// Collect a charge after the application has confirmed consent and billing limits.
    /// Credit balances only when the reported status is `Succeeded`.
    pub async fn charge_off_session(&self, options: OffSessionCharge) -> Result<ChargeOutcome> {
        validate_id(&options.customer_id, "cus_")?;
        let currency = options.currency.unwrap_or_else(|| "usd".to_owned());
        validate_currency(&currency)?;
        let method = match options.payment_method_id {
            Some(id) if !id.is_empty() => Some(id),
            _ => self.saved_payment_method(&options.customer_id).await?,
        };
        let Some(method) = method else {
            return ChargeOutcome::failed(
                None,
                Some(PaymentFailure {
                    message: Some("No saved card on file for this customer.".to_owned()),
                    decline_code: None,
                }),
            );
        };
        validate_id(&method, "pm_")?;
        let mut form = fields([
            ("customer", options.customer_id),
            ("amount", options.amount_cents.to_string()),
            ("currency", currency),
            ("payment_method", method),
            ("off_session", "true".to_owned()),
            ("confirm", "true".to_owned()),
            ("automatic_payment_methods[enabled]", "true".to_owned()),
            (
                "automatic_payment_methods[allow_redirects]",
                "never".to_owned(),
            ),
        ]);
        if let Some(description) = options.description {
            form.push(("description".to_owned(), description));
        }
        form.extend(metadata(&options.metadata, false));
        let response = self
            .submit_form(
                &["v1", "payment_intents"],
                form,
                Some(&options.idempotency_key),
                None,
            )
            .await?;
        if response.status().as_u16() == 402 {
            let rejection: CardErrorEnvelope = json(response).await?;
            if rejection.error.kind != "card_error" {
                return Err(HttpError::Rejected(402).into());
            }
            return ChargeOutcome::failed(
                rejection.error.payment_intent,
                Some(rejection.error.failure),
            );
        }
        let mut intent: PaymentIntent = json(accepted(response)?).await?;
        if intent.status != "succeeded" {
            let failure = intent.last_payment_error.take();
            return ChargeOutcome::failed(Some(intent), failure);
        }
        validate_id(&intent.id, "pi_")?;
        Ok(ChargeOutcome {
            id: Some(intent.id),
            status: ChargeStatus::Succeeded,
            amount_cents: intent
                .amount_received
                .filter(|amount| *amount > 0)
                .unwrap_or(options.amount_cents.get()),
            decline_code: None,
            failure_message: None,
        })
    }

    async fn saved_payment_method(&self, customer: &str) -> Result<Option<String>> {
        if let Ok(settings) = self
            .get::<CustomerPaymentSettings>(&["v1", "customers", customer], &[])
            .await
            && !settings.deleted
            && let Some(method) = settings
                .invoice_settings
                .and_then(|settings| settings.default_payment_method)
        {
            return Ok(Some(method.as_str().to_owned()));
        }
        let methods: PaymentMethods = self
            .get(
                &["v1", "payment_methods"],
                &[("customer", customer), ("type", "card"), ("limit", "1")],
            )
            .await?;
        Ok(methods.data.into_iter().next().map(|method| method.id))
    }
}
