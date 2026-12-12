use std::{fmt, num::NonZeroU32};

use molecule_api::database::DatabaseError;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AdjustmentKind {
    Add,
    Remove,
    Set,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Adjustment {
    pub variant_id: Option<String>,
    pub quantity: i64,
    #[serde(rename = "type")]
    pub kind: AdjustmentKind,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stock {
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub available: i64,
    pub reserved: i64,
    pub total: i64,
    pub low_stock_threshold: i64,
    pub is_low_stock: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reservation {
    pub id: Uuid,
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub order_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<Uuid>,
    pub created_at: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReservationAction {
    Release,
    Confirm,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReserveStock {
    pub quantity: Option<i64>,
    pub order_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub available: i64,
    pub threshold: i64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MovementKind {
    Adjustment,
    Reservation,
    Release,
    Confirmation,
}

impl MovementKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Adjustment => "adjustment",
            Self::Reservation => "reservation",
            Self::Release => "release",
            Self::Confirmation => "confirmation",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Movement {
    pub id: Uuid,
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    #[serde(rename = "type")]
    pub kind: MovementKind,
    pub quantity: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference_id: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct MovementPage {
    pub data: Vec<Movement>,
    pub total: u64,
    pub page: NonZeroU32,
    pub limit: NonZeroU32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkItemResult {
    pub product_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant_id: Option<String>,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stock: Option<Stock>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct BulkUpdateResult {
    pub total: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub results: Vec<BulkItemResult>,
}

#[derive(Debug)]
pub enum InventoryError {
    NegativeQuantity,
    InvalidQuantity,
    StockLimitExceeded,
    OrderRequired,
    StockNotFound,
    ReservationNotFound,
    Forbidden,
    InsufficientAvailable,
    InsufficientStock,
    InsufficientStockSet,
    Database(DatabaseError),
}

impl InventoryError {
    pub const fn message(&self) -> &'static str {
        match self {
            Self::NegativeQuantity => "Quantity must be non-negative",
            Self::InvalidQuantity => "Quantity must be at least 1",
            Self::StockLimitExceeded => "Stock exceeds the supported quantity",
            Self::OrderRequired => "Order ID is required",
            Self::StockNotFound => "Stock record not found",
            Self::ReservationNotFound => "Reservation not found",
            Self::Forbidden => "You do not have permission to modify this reservation",
            Self::InsufficientAvailable => "Insufficient stock available",
            Self::InsufficientStock => "Cannot remove: would drop below reserved quantity",
            Self::InsufficientStockSet => "Cannot set: value is below reserved quantity",
            Self::Database(_) => "Inventory storage operation failed",
        }
    }
}

impl fmt::Display for InventoryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for InventoryError {}

impl From<DatabaseError> for InventoryError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}
