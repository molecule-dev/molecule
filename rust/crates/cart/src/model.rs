use bigdecimal::{BigDecimal, RoundingMode, ToPrimitive};
use molecule_api::middleware::validation::coerce_numeric_text;
use serde::{Deserialize, Deserializer, Serialize, de::Error as _};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Price supplied by a cart client for display. Checkout resolves prices from its catalog.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DisplayPrice(u64);

impl DisplayPrice {
    pub const MAX_CENTS: u64 = 9_999_999_999;

    pub fn from_amount(amount: f64) -> Option<Self> {
        if !(0.0..=Self::MAX_CENTS as f64 / 100.0).contains(&amount) {
            return None;
        }
        (decimal(amount)? * BigDecimal::from(100))
            .with_scale_round(0, RoundingMode::HalfUp)
            .to_u64()
            .map(Self)
    }

    pub fn amount(self) -> f64 {
        self.0 as f64 / 100.0
    }

    pub fn as_decimal(self) -> String {
        format!("{}.{:02}", self.0 / 100, self.0 % 100)
    }
}

impl Serialize for DisplayPrice {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_f64(self.amount())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub struct Quantity(u32);

impl Quantity {
    pub fn new(quantity: u32) -> Option<Self> {
        (quantity > 0 && quantity <= i32::MAX as u32).then_some(Self(quantity))
    }

    pub fn get(self) -> u32 {
        self.0
    }

    pub fn checked_add(self, other: Self) -> Option<Self> {
        self.0.checked_add(other.0).and_then(Self::new)
    }
}

#[derive(Clone, Debug)]
pub struct AddItem {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub name: String,
    pub price: DisplayPrice,
    pub quantity: Quantity,
    pub image: Option<String>,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: Uuid,
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub name: String,
    pub price: DisplayPrice,
    pub quantity: Quantity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DiscountType {
    Percentage,
    Fixed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Coupon {
    pub code: String,
    #[serde(rename = "type")]
    pub discount_type: DiscountType,
    #[serde(deserialize_with = "coupon_amount")]
    pub value: f64,
}

impl Coupon {
    pub(crate) fn valid(&self) -> bool {
        !self.code.is_empty() && valid_discount(self.value)
    }
}

fn coupon_amount<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    let value = Value::deserialize(deserializer)?;
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => Some(coerce_numeric_text(&text)),
        _ => None,
    }
    .filter(|value| value.is_finite())
    .ok_or_else(|| D::Error::custom("coupon value must be a finite number"))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cart {
    pub id: Uuid,
    pub user_id: String,
    pub items: Vec<Item>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coupon: Option<Coupon>,
    pub subtotal: f64,
    pub discount: f64,
    pub tax: f64,
    pub total: f64,
    pub updated_at: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub item_count: u64,
    pub unique_items: usize,
    pub subtotal: f64,
    pub total: f64,
}

impl Cart {
    pub(crate) fn assemble(
        id: Uuid,
        user_id: String,
        items: Vec<Item>,
        coupon: Option<Coupon>,
        updated_at: String,
    ) -> Self {
        let subtotal = subtotal_decimal(&items);
        let discount = discount_decimal(coupon.as_ref(), &subtotal);
        let taxable = &subtotal - &discount;
        let tax = compute_tax(as_amount(&taxable));
        let total = taxable + decimal(tax).unwrap_or_default();
        Self {
            id,
            user_id,
            items,
            coupon,
            subtotal: as_amount(&subtotal),
            discount: as_amount(&discount),
            tax,
            total: as_amount(&total),
            updated_at,
        }
    }

    pub fn summary(&self) -> Summary {
        Summary {
            item_count: self
                .items
                .iter()
                .map(|item| u64::from(item.quantity.get()))
                .sum(),
            unique_items: self.items.len(),
            subtotal: self.subtotal,
            total: self.total,
        }
    }
}

pub fn compute_subtotal(items: &[Item]) -> f64 {
    as_amount(&subtotal_decimal(items))
}

fn subtotal_decimal(items: &[Item]) -> BigDecimal {
    let cents: u128 = items
        .iter()
        .map(|item| u128::from(item.price.0) * u128::from(item.quantity.get()))
        .sum();
    BigDecimal::new(cents.into(), 2)
}

pub fn compute_discount(coupon: Option<&Coupon>, subtotal: f64) -> f64 {
    decimal(subtotal).map_or(0.0, |subtotal| {
        as_amount(&discount_decimal(coupon, &subtotal))
    })
}

fn valid_discount(value: f64) -> bool {
    value.is_finite() && value >= 0.0
}

fn discount_decimal(coupon: Option<&Coupon>, subtotal: &BigDecimal) -> BigDecimal {
    let Some(coupon) = coupon.filter(|coupon| valid_discount(coupon.value)) else {
        return BigDecimal::default();
    };
    let Some(value) = decimal(coupon.value) else {
        return BigDecimal::default();
    };
    let discount = match coupon.discount_type {
        DiscountType::Percentage => (subtotal * value * BigDecimal::new(1.into(), 2))
            .with_scale_round(2, RoundingMode::HalfUp),
        DiscountType::Fixed => value,
    };
    discount.min(subtotal.clone())
}

fn decimal(value: f64) -> Option<BigDecimal> {
    value.to_string().parse().ok()
}

fn as_amount(value: &BigDecimal) -> f64 {
    value.to_f64().unwrap_or(f64::INFINITY)
}

pub fn compute_tax(_taxable: f64) -> f64 {
    0.0
}
