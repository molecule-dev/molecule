//! Provider-independent drug catalog and reported interactions.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{Category, Registry},
    http::HttpError,
};

pub const DRUG_DATABASE: Category<dyn DrugDatabase> = Category::new("drug-database");

/// The identifier is opaque to the caller and meaningful only to the issuing provider.
#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(transparent)]
pub struct DrugId(pub String);

impl DrugId {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<&str> for DrugId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrugMatch {
    pub id: DrugId,
    pub name: String,
    pub generic_name: Option<String>,
    pub brand_name: Option<String>,
    pub source: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct DrugIngredient {
    pub id: Option<DrugId>,
    pub name: String,
    pub strength: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrugDetail {
    #[serde(flatten)]
    pub matched: DrugMatch,
    pub dosage_forms: Vec<String>,
    pub ingredients: Vec<DrugIngredient>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Unknown,
    Low,
    Moderate,
    High,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrugInteraction {
    pub drug_ids: Vec<DrugId>,
    pub severity: Severity,
    pub description: String,
    pub sources: Vec<String>,
}

#[derive(Debug)]
pub enum DrugDatabaseError {
    MissingProvider,
    InvalidIdentifier,
    InvalidQuery,
    Http(HttpError),
}

impl fmt::Display for DrugDatabaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider => formatter.write_str("Drug database provider not configured."),
            Self::InvalidIdentifier => formatter.write_str("Invalid provider drug identifier"),
            Self::InvalidQuery => {
                formatter.write_str("Drug catalog query exceeds the provider limit")
            }
            Self::Http(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for DrugDatabaseError {}

impl From<HttpError> for DrugDatabaseError {
    fn from(error: HttpError) -> Self {
        Self::Http(error)
    }
}

#[async_trait]
pub trait DrugDatabase: Send + Sync {
    async fn search_drug(&self, query: &str) -> Result<Vec<DrugMatch>, DrugDatabaseError>;
    async fn get_drug(&self, id: &DrugId) -> Result<Option<DrugDetail>, DrugDatabaseError>;

    /// An empty report also covers retired provider endpoints. It carries no clinical safety guarantee.
    async fn check_interactions(
        &self,
        ids: &[DrugId],
    ) -> Result<Vec<DrugInteraction>, DrugDatabaseError>;
    async fn get_ndcs(&self, id: &DrugId) -> Result<Vec<String>, DrugDatabaseError>;
}

pub fn set_provider(registry: &Registry, provider: Arc<dyn DrugDatabase>) {
    registry.bond(DRUG_DATABASE, provider);
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn DrugDatabase>, DrugDatabaseError> {
    registry
        .get(DRUG_DATABASE)
        .ok_or(DrugDatabaseError::MissingProvider)
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.get(DRUG_DATABASE).is_some()
}
