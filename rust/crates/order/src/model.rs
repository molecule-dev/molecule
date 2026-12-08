use serde::{Deserialize, Deserializer, Serialize, de::Error};
use serde_json::{Map, Value};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OrderStatus {
    Pending,
    Confirmed,
    Processing,
    Shipped,
    Delivered,
    Cancelled,
    Refunded,
}

impl OrderStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Confirmed => "confirmed",
            Self::Processing => "processing",
            Self::Shipped => "shipped",
            Self::Delivered => "delivered",
            Self::Cancelled => "cancelled",
            Self::Refunded => "refunded",
        }
    }

    pub const fn can_transition_to(self, target: Self) -> bool {
        matches!(
            (self, target),
            (Self::Pending, Self::Confirmed | Self::Cancelled)
                | (Self::Confirmed, Self::Processing | Self::Cancelled)
                | (Self::Processing, Self::Shipped | Self::Cancelled)
                | (Self::Shipped, Self::Delivered)
                | (Self::Delivered, Self::Refunded)
        )
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Address {
    pub line1: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line2: Option<String>,
    pub city: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    pub postal_code: String,
    pub country: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderItem {
    pub id: Uuid,
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub name: String,
    pub price: f64,
    pub quantity: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub id: Uuid,
    pub user_id: Uuid,
    pub status: OrderStatus,
    #[serde(default)]
    pub items: Vec<OrderItem>,
    pub subtotal: f64,
    pub tax: f64,
    pub shipping: f64,
    pub discount: f64,
    pub total: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shipping_address: Option<Address>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_address: Option<Address>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderEvent {
    pub id: Uuid,
    pub order_id: Uuid,
    pub status: OrderStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refund {
    pub order_id: Uuid,
    pub amount: f64,
    pub status: OrderStatus,
    pub refunded_at: String,
}

#[derive(Debug, Serialize)]
pub struct Paginated<T> {
    pub data: Vec<T>,
    pub total: u64,
    pub page: u32,
    pub limit: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewOrder {
    pub shipping_address: Option<Address>,
    pub billing_address: Option<Address>,
    pub payment_id: Option<String>,
    pub notes: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NewItem {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub name: String,
    pub price: f64,
    #[serde(deserialize_with = "quantity")]
    pub quantity: u32,
    pub image: Option<String>,
}

impl NewItem {
    pub fn valid(&self) -> bool {
        fits_column(&self.product_id)
            && fits_column(&self.name)
            && self
                .variant_id
                .as_deref()
                .is_none_or(|id| id.chars().count() <= 255)
            && Money::read(self.price).is_some()
    }
}

fn quantity<'de, D: Deserializer<'de>>(decoder: D) -> Result<u32, D::Error> {
    let value = f64::deserialize(decoder)?;
    if value.fract() != 0.0 || !(1.0..=f64::from(i32::MAX)).contains(&value) {
        return Err(D::Error::custom(
            "quantity must be a positive 32-bit integer",
        ));
    }
    Ok(value as u32)
}

fn fits_column(value: &str) -> bool {
    !value.is_empty() && value.chars().count() <= 255
}

#[derive(Clone, Copy)]
pub(crate) struct Money(i64);

impl Money {
    pub(crate) const ZERO: Self = Self(0);
    const MAX: i64 = 999_999_999_999;

    pub fn read(value: f64) -> Option<Self> {
        let cents = (value * 100.0).round();
        (value.is_finite() && value >= 0.0 && cents <= Self::MAX as f64)
            .then_some(Self(cents as i64))
    }

    pub fn value(self) -> f64 {
        self.0 as f64 / 100.0
    }

    pub fn line_total(self, quantity: u32) -> Option<i64> {
        self.0.checked_mul(i64::from(quantity))
    }
}

pub(crate) struct Amounts {
    pub(crate) tax: Money,
    pub(crate) shipping: Money,
    pub(crate) discount: Money,
}

impl Amounts {
    pub fn total(&self, subtotal: i64) -> Option<(Money, Money)> {
        if !(0..=Money::MAX).contains(&subtotal) {
            return None;
        }
        let total = subtotal + self.tax.0 + self.shipping.0 - self.discount.0;
        (total.abs() <= Money::MAX).then_some((Money(subtotal), Money(total)))
    }
}

#[derive(Default, Deserialize)]
pub(crate) struct RefundInput {
    pub amount: Option<f64>,
    pub reason: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct ChangeInput {
    pub status: OrderStatus,
    pub metadata: Option<Map<String, Value>>,
}
