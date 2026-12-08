use serde::{Deserialize, Serialize};

use crate::bond::Category;

pub const PLANS: Category<dyn PlanService> = Category::new("plans");

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(from = "String", into = "String")]
pub enum PlanAlias {
    #[default]
    None,
    Monthly,
    Yearly,
    Named(String),
}

impl From<String> for PlanAlias {
    fn from(value: String) -> Self {
        match value.as_str() {
            "" => Self::None,
            "monthly" => Self::Monthly,
            "yearly" => Self::Yearly,
            _ => Self::Named(value),
        }
    }
}

impl From<PlanAlias> for String {
    fn from(value: PlanAlias) -> Self {
        match value {
            PlanAlias::None => String::new(),
            PlanAlias::Monthly => "monthly".to_owned(),
            PlanAlias::Yearly => "yearly".to_owned(),
            PlanAlias::Named(name) => name,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanPeriod {
    #[default]
    #[serde(rename = "")]
    None,
    Month,
    Year,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Capabilities {
    pub premium: bool,
}

/// A subscription plan associated with a provider's product and price IDs.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub plan_key: String,
    pub platform_key: String,
    pub platform_product_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub platform_price_ids: Vec<String>,
    pub alias: PlanAlias,
    pub period: PlanPeriod,
    pub price: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_renews: Option<bool>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_key: Option<String>,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_description_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highlighted_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub highlighted_description_key: Option<String>,
    pub capabilities: Capabilities,
}

impl Plan {
    /// Resolve a verified provider identifier to its configured product or price.
    pub fn matches_product(&self, id: &str) -> bool {
        !id.is_empty()
            && (self.platform_product_id == id
                || self.platform_price_ids.iter().any(|price| price == id))
    }
}

/// Application-scoped plan definitions used by billing and payment verification.
pub trait PlanService: Send + Sync {
    fn find(&self, key: &str) -> Option<Plan>;
    fn all(&self) -> Vec<Plan>;
    fn register(&self, entries: Vec<Plan>);

    fn default_plan(&self) -> Option<Plan> {
        self.find("")
    }

    fn find_by_product(&self, product: &str) -> Option<Plan> {
        self.all()
            .into_iter()
            .find(|plan| plan.matches_product(product))
    }

    fn find_by_provider_product(&self, provider: &str, product: &str) -> Option<Plan> {
        self.all()
            .into_iter()
            .find(|plan| plan.platform_key == provider && plan.matches_product(product))
    }
}
