use std::{fmt, sync::Arc};

use super::{FoodNutrition, NUTRITION_DATABASE, NutritionDatabase, NutritionError, SearchOptions};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Food and barcode lookups through one application's nutrition provider.
pub struct NutritionClient<'a>(&'a Registry);

impl<'a> NutritionClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(NUTRITION_DATABASE);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn NutritionDatabase>) -> Result<(), AlreadyBonded> {
        self.0.register(NUTRITION_DATABASE, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(NUTRITION_DATABASE)
    }

    pub fn provider(&self) -> Result<Arc<dyn NutritionDatabase>, NutritionClientError> {
        super::provider(self.0).map_err(|source| NutritionClientError::NotConfigured {
            source,
            message: translate(
                self.0,
                "nutritionDatabase.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Nutrition-database provider not configured. Bond one first using bond('nutrition-database', provider).",
                    ),
                    ..TranslateOptions::default()
                },
            ),
        })
    }

    pub async fn search_food(
        &self,
        query: &str,
        options: SearchOptions,
    ) -> Result<Vec<FoodNutrition>, NutritionClientError> {
        Ok(self.provider()?.search_food(query, options).await?)
    }

    pub async fn get_food_by_barcode(
        &self,
        barcode: &str,
    ) -> Result<Option<FoodNutrition>, NutritionClientError> {
        Ok(self.provider()?.get_food_by_barcode(barcode).await?)
    }

    pub async fn get_food(&self, id: &str) -> Result<Option<FoodNutrition>, NutritionClientError> {
        Ok(self.provider()?.get_food(id).await?)
    }
}

#[derive(Debug)]
pub enum NutritionClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(NutritionError),
}

impl From<NutritionError> for NutritionClientError {
    fn from(error: NutritionError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for NutritionClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for NutritionClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
