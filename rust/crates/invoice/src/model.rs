use std::{fmt, str::FromStr};

use bigdecimal::{BigDecimal, RoundingMode, ToPrimitive};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

const MAX_CENTS: u64 = 999_999_999_999;
pub const MAX_AMOUNT: f64 = MAX_CENTS as f64 / 100.0;

pub const INVOICE_STATUSES: [InvoiceStatus; 6] = [
    InvoiceStatus::Draft,
    InvoiceStatus::Sent,
    InvoiceStatus::Partial,
    InvoiceStatus::Paid,
    InvoiceStatus::Overdue,
    InvoiceStatus::Void,
];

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

    pub(crate) fn exceeds_amount_limit(&self) -> bool {
        self.field == "total" && self.code == "too_big"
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
    let mut subtotal = BigDecimal::default();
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
        subtotal += decimal(item.quantity)? * decimal(item.unit_price)?;
    }
    let subtotal = subtotal.with_scale_round(2, RoundingMode::HalfUp);
    let percent = decimal(tax_rate)? * BigDecimal::new(1.into(), 2);
    let tax = (&subtotal * percent).with_scale_round(2, RoundingMode::HalfUp);
    let total = &subtotal + &tax;
    Ok(Totals {
        subtotal: money(subtotal)?,
        tax_amount: money(tax)?,
        total: money(total)?,
    })
}

pub(crate) fn round_money(value: f64) -> Result<f64, InvalidInvoice> {
    money(decimal(value)?.with_scale_round(2, RoundingMode::HalfUp))
}

pub(crate) fn add_money(left: f64, right: f64) -> Result<f64, InvalidInvoice> {
    let sum = decimal(left)? + decimal(right)?;
    money(sum.with_scale_round(2, RoundingMode::HalfUp))
}

fn decimal(value: f64) -> Result<BigDecimal, InvalidInvoice> {
    // The TypeScript service uses the shortest decimal spelling of each JSON number.
    BigDecimal::from_str(&value.to_string()).map_err(|_| amount_limit())
}

fn money(value: BigDecimal) -> Result<f64, InvalidInvoice> {
    if !(BigDecimal::default()..=BigDecimal::new(MAX_CENTS.into(), 2)).contains(&value) {
        return Err(amount_limit());
    }
    value.to_f64().ok_or_else(amount_limit)
}

fn amount_limit() -> InvalidInvoice {
    InvalidInvoice::new("total", "too_big", "Amount exceeds the invoice limit")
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

pub(crate) fn due_date(value: &str) -> Option<NaiveDate> {
    let day = value.get(..10)?;
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    (!day.starts_with("0000-") && date.to_string() == day).then_some(date)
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

fn validate_line_items(items: &[LineItem]) -> Result<(), InvalidInvoice> {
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
        if item.quantity > MAX_AMOUNT {
            return Err(InvalidInvoice::new(
                format!("items.{index}.quantity"),
                "too_big",
                "Too big: expected number to be <=9999999999.99",
            ));
        }
        if !item.unit_price.is_finite() || item.unit_price < 0.0 {
            return Err(InvalidInvoice::new(
                format!("items.{index}.unit_price"),
                "too_small",
                "Unit price must be nonnegative",
            ));
        }
        if item.unit_price > MAX_AMOUNT {
            return Err(InvalidInvoice::new(
                format!("items.{index}.unit_price"),
                "too_big",
                "Too big: expected number to be <=9999999999.99",
            ));
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize)]
pub struct NewInvoice {
    pub client_id: String,
    pub items: Vec<LineItem>,
    #[serde(default, deserialize_with = "present")]
    pub due_date: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub notes: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub tax_rate: Option<f64>,
    #[serde(default, deserialize_with = "present")]
    pub currency: Option<String>,
}

impl NewInvoice {
    pub fn validate(&self) -> Result<Totals, InvalidInvoice> {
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
        validate_line_items(&self.items)?;
        if let Some(currency) = &self.currency {
            validate_currency(currency)?;
        }
        compute_totals(&self.items, self.tax_rate.unwrap_or_default())
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct InvoicePatch {
    #[serde(default, deserialize_with = "present")]
    pub items: Option<Vec<LineItem>>,
    #[serde(default, deserialize_with = "present")]
    pub due_date: Option<String>,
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
    pub fn validate(&self) -> Result<(), InvalidInvoice> {
        if let Some(currency) = &self.currency {
            validate_currency(currency)?;
        }
        if let Some(tax_rate) = self.tax_rate {
            validate_tax(tax_rate)?;
        }
        if let Some(items) = &self.items {
            validate_line_items(items)?;
            compute_totals(items, self.tax_rate.unwrap_or_default())?;
        }
        Ok(())
    }
}
