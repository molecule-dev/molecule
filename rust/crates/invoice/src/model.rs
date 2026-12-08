use std::fmt;

use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

const MAX_CENTS: f64 = 999_999_999_999.0;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InvoiceStatus {
    Draft,
    Sent,
    Partial,
    Paid,
    Overdue,
    Void,
}

impl InvoiceStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Sent => "sent",
            Self::Partial => "partial",
            Self::Paid => "paid",
            Self::Overdue => "overdue",
            Self::Void => "void",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct LineItem {
    pub description: String,
    pub quantity: f64,
    pub unit_price: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Invoice {
    pub id: Uuid,
    pub user_id: Uuid,
    pub client_id: String,
    pub number: String,
    pub status: InvoiceStatus,
    pub items: Vec<LineItem>,
    pub subtotal: f64,
    pub tax_rate: f64,
    pub tax_amount: f64,
    pub total: f64,
    pub amount_paid: f64,
    pub currency: String,
    pub issue_date: NaiveDate,
    pub due_date: Option<NaiveDate>,
    #[serde(serialize_with = "optional_iso")]
    pub paid_at: Option<DateTime<Utc>>,
    pub notes: Option<String>,
    #[serde(serialize_with = "iso")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "iso")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Totals {
    pub subtotal: f64,
    pub tax_amount: f64,
    pub total: f64,
}

/// A validation failure with the same field paths used by the TypeScript invoice schema.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct InvalidInvoice {
    pub field: String,
    pub code: &'static str,
    pub message: &'static str,
}

impl InvalidInvoice {
    pub(crate) fn new(field: impl Into<String>, code: &'static str, message: &'static str) -> Self {
        Self {
            field: field.into(),
            code,
            message,
        }
    }
}

impl fmt::Display for InvalidInvoice {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

impl std::error::Error for InvalidInvoice {}

pub fn compute_totals(items: &[LineItem], tax_rate: f64) -> Result<Totals, InvalidInvoice> {
    validate_tax(tax_rate)?;
    for (index, item) in items.iter().enumerate() {
        if item.description.is_empty() {
            return Err(InvalidInvoice::new(
                format!("items.{index}.description"),
                "too_small",
                "Description is required",
            ));
        }
        if !item.quantity.is_finite() || item.quantity <= 0.0 {
            return Err(InvalidInvoice::new(
                format!("items.{index}.quantity"),
                "too_small",
                "Quantity must be positive",
            ));
        }
        if !item.unit_price.is_finite() || item.unit_price < 0.0 {
            return Err(InvalidInvoice::new(
                format!("items.{index}.unit_price"),
                "too_small",
                "Unit price must be nonnegative",
            ));
        }
    }
    let subtotal = round_money(
        items
            .iter()
            .map(|item| item.quantity * item.unit_price)
            .sum(),
    )?;
    let tax_amount = round_money(subtotal * (tax_rate / 100.0))?;
    let total = round_money(subtotal + tax_amount)?;
    Ok(Totals {
        subtotal,
        tax_amount,
        total,
    })
}

pub(crate) fn round_money(value: f64) -> Result<f64, InvalidInvoice> {
    let cents = (value * 100.0).round();
    if !(0.0..=MAX_CENTS).contains(&cents) {
        return Err(InvalidInvoice::new(
            "total",
            "too_big",
            "Amount exceeds the invoice limit",
        ));
    }
    Ok(cents / 100.0)
}

fn validate_tax(value: f64) -> Result<(), InvalidInvoice> {
    if !(0.0..=100.0).contains(&value) {
        return Err(InvalidInvoice::new(
            "tax_rate",
            "invalid_value",
            "Tax rate must be between zero and 100",
        ));
    }
    Ok(())
}

fn validate_currency(value: &str) -> Result<(), InvalidInvoice> {
    if !(3..=8).contains(&value.encode_utf16().count()) {
        return Err(InvalidInvoice::new(
            "currency",
            "invalid_value",
            "Currency must have three to eight characters",
        ));
    }
    Ok(())
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(input).map(Some)
}

fn iso<S: serde::Serializer>(at: &DateTime<Utc>, out: S) -> Result<S::Ok, S::Error> {
    out.serialize_str(&at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

fn optional_iso<S: serde::Serializer>(
    at: &Option<DateTime<Utc>>,
    out: S,
) -> Result<S::Ok, S::Error> {
    match at {
        Some(at) => iso(at, out),
        None => out.serialize_none(),
    }
}

#[derive(Deserialize)]
pub(crate) struct NewInvoice {
    pub client_id: String,
    pub items: Vec<LineItem>,
    #[serde(default, deserialize_with = "present")]
    pub due_date: Option<NaiveDate>,
    #[serde(default, deserialize_with = "present")]
    pub notes: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub tax_rate: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    pub currency: Option<String>,
}

impl NewInvoice {
    pub(crate) fn validate(&self) -> Result<Totals, InvalidInvoice> {
        if self.client_id.is_empty() || self.client_id.chars().count() > 255 {
            return Err(InvalidInvoice::new(
                "client_id",
                "invalid_value",
                "Client ID must have one to 255 characters",
            ));
        }
        if self.items.is_empty() {
            return Err(InvalidInvoice::new(
                "items",
                "too_small",
                "At least one invoice line is required",
            ));
        }
        if let Some(currency) = &self.currency {
            validate_currency(currency)?;
        }
        compute_totals(&self.items, self.tax_rate.unwrap_or_default())
    }
}

#[derive(Deserialize)]
pub(crate) struct InvoicePatch {
    #[serde(default, deserialize_with = "present")]
    pub items: Option<Vec<LineItem>>,
    #[serde(default, deserialize_with = "present")]
    pub due_date: Option<NaiveDate>,
    #[serde(default, deserialize_with = "present")]
    pub notes: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub tax_rate: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    pub currency: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub status: Option<InvoiceStatus>,
}

impl InvoicePatch {
    pub(crate) fn validate(&self) -> Result<(), InvalidInvoice> {
        if let Some(currency) = &self.currency {
            validate_currency(currency)?;
        }
        if let Some(tax_rate) = self.tax_rate {
            validate_tax(tax_rate)?;
        }
        if let Some(items) = &self.items {
            compute_totals(items, self.tax_rate.unwrap_or_default())?;
        }
        Ok(())
    }
}
