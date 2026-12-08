//! A provider-neutral food nutrition catalog.

mod client;

pub use client::{NutritionClient, NutritionClientError};

use std::{fmt, num::NonZeroU32, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{Category, MissingBond, Registry},
    http::HttpError,
};

pub const NUTRITION_DATABASE: Category<dyn NutritionDatabase> = Category::new("nutrition-database");

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    G,
    Ml,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NutritionFacts {
    pub reference_quantity: f64,
    pub reference_unit: Unit,
    pub calories: Option<f64>,
    pub protein: Option<f64>,
    pub fat: Option<f64>,
    pub saturated_fat: Option<f64>,
    pub carbs: Option<f64>,
    pub sugar: Option<f64>,
    pub fiber: Option<f64>,
    /// Milligrams.
    pub sodium: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ServingSize {
    pub quantity: f64,
    pub unit: Unit,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ServingNutrition {
    #[serde(flatten)]
    pub nutrition: NutritionFacts,
    pub serving: ServingSize,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoodNutrition {
    pub id: String,
    pub name: String,
    pub brand: Option<String>,
    pub barcode: Option<String>,
    pub nutrition: NutritionFacts,
    pub per_serving: Option<ServingNutrition>,
    pub image_url: Option<String>,
    pub ingredients_text: String,
    pub source: String,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct SearchOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<NonZeroU32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<NonZeroU32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NutritionError {
    Transport(HttpError),
    RateLimited { retry_after_seconds: Option<u64> },
}

impl fmt::Display for NutritionError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(error) => error.fmt(out),
            Self::RateLimited { .. } => {
                out.write_str("Nutrition provider rate limit exceeded (HTTP 429)")
            }
        }
    }
}

impl std::error::Error for NutritionError {}

impl From<HttpError> for NutritionError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

pub type Result<T> = std::result::Result<T, NutritionError>;

#[async_trait]
pub trait NutritionDatabase: Send + Sync {
    async fn search_food(&self, query: &str, options: SearchOptions) -> Result<Vec<FoodNutrition>>;
    async fn get_food_by_barcode(&self, barcode: &str) -> Result<Option<FoodNutrition>>;
    async fn get_food(&self, id: &str) -> Result<Option<FoodNutrition>>;
}

pub fn provider(
    registry: &Registry,
) -> std::result::Result<Arc<dyn NutritionDatabase>, MissingBond> {
    registry.require(NUTRITION_DATABASE)
}
