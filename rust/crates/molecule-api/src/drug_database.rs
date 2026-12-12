//! Provider-independent drug catalog and reported interactions.

use std::{fmt, sync::Arc};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::{
    bond::{AlreadyBonded, Category, MissingBond, Registry},
    http::HttpError,
    i18n::{TranslateOptions, translate},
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
    MissingProvider {
        source: MissingBond,
        message: String,
    },
    InvalidIdentifier,
    InvalidQuery,
    Http(HttpError),
}

impl fmt::Display for DrugDatabaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingProvider { message, .. } => formatter.write_str(message),
            Self::InvalidIdentifier => formatter.write_str("Invalid provider drug identifier"),
            Self::InvalidQuery => {
                formatter.write_str("Drug catalog query exceeds the provider limit")
            }
            Self::Http(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for DrugDatabaseError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::MissingProvider { source, .. } => Some(source),
            Self::Http(source) => Some(source),
            _ => None,
        }
    }
}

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

pub fn set_provider(
    registry: &Registry,
    provider: Arc<dyn DrugDatabase>,
) -> Result<(), AlreadyBonded> {
    registry.expect_bond(DRUG_DATABASE);
    registry.register(DRUG_DATABASE, provider).map(|_| ())
}

pub fn get_provider(registry: &Registry) -> Result<Arc<dyn DrugDatabase>, DrugDatabaseError> {
    registry.expect_bond(DRUG_DATABASE);
    registry
        .require(DRUG_DATABASE)
        .map_err(|source| DrugDatabaseError::MissingProvider {
            source,
            message: translate(
                registry,
                "drugDatabase.error.noProvider",
                None,
                TranslateOptions {
                    default_value: Some(
                        "Drug-database provider not configured. Bond one first using bond('drug-database', provider).",
                    ),
                    ..TranslateOptions::default()
                },
            ),
        })
}

pub fn has_provider(registry: &Registry) -> bool {
    registry.is_bonded(DRUG_DATABASE)
}

pub async fn search_drug(
    registry: &Registry,
    query: &str,
) -> Result<Vec<DrugMatch>, DrugDatabaseError> {
    get_provider(registry)?.search_drug(query).await
}

pub async fn get_drug(
    registry: &Registry,
    id: &DrugId,
) -> Result<Option<DrugDetail>, DrugDatabaseError> {
    get_provider(registry)?.get_drug(id).await
}

/// An empty result means the selected provider reported no interactions.
pub async fn check_interactions(
    registry: &Registry,
    ids: &[DrugId],
) -> Result<Vec<DrugInteraction>, DrugDatabaseError> {
    get_provider(registry)?.check_interactions(ids).await
}

pub async fn get_ndcs(registry: &Registry, id: &DrugId) -> Result<Vec<String>, DrugDatabaseError> {
    get_provider(registry)?.get_ndcs(id).await
}
