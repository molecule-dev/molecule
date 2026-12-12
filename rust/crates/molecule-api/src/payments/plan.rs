use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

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

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(from = "String", into = "String")]
pub enum PlanPeriod {
    #[default]
    None,
    Month,
    Year,
    Custom(String),
}

impl From<String> for PlanPeriod {
    fn from(value: String) -> Self {
        match value.as_str() {
            "" => Self::None,
            "month" => Self::Month,
            "year" => Self::Year,
            _ => Self::Custom(value),
        }
    }
}

impl From<PlanPeriod> for String {
    fn from(value: PlanPeriod) -> Self {
        match value {
            PlanPeriod::None => String::new(),
            PlanPeriod::Month => "month".to_owned(),
            PlanPeriod::Year => "year".to_owned(),
            PlanPeriod::Custom(name) => name,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct Capabilities {
    pub premium: bool,
}

/// A subscription plan associated with a provider's product and price IDs.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Plan {
    pub plan_key: String,
    pub platform_key: String,
    pub platform_product_id: String,
    pub platform_price_ids: Vec<String>,
    pub alias: PlanAlias,
    pub period: PlanPeriod,
    pub price: String,
    pub auto_renews: Option<bool>,
    pub title: String,
    pub title_key: Option<String>,
    pub description: String,
    pub description_key: Option<String>,
    pub short_description: Option<String>,
    pub short_description_key: Option<String>,
    pub highlighted_description: Option<String>,
    pub highlighted_description_key: Option<String>,
    pub capabilities: Capabilities,
    pub extra_capabilities: BTreeMap<String, bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanWire {
    plan_key: String,
    platform_key: String,
    platform_product_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    platform_price_ids: Vec<String>,
    alias: PlanAlias,
    period: PlanPeriod,
    price: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_renews: Option<bool>,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title_key: Option<String>,
    description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    short_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    short_description_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    highlighted_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    highlighted_description_key: Option<String>,
    capabilities: BTreeMap<String, bool>,
}

impl Serialize for Plan {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut capabilities = self.extra_capabilities.clone();
        capabilities.insert("premium".to_owned(), self.capabilities.premium);
        PlanWire {
            plan_key: self.plan_key.clone(),
            platform_key: self.platform_key.clone(),
            platform_product_id: self.platform_product_id.clone(),
            platform_price_ids: self.platform_price_ids.clone(),
            alias: self.alias.clone(),
            period: self.period.clone(),
            price: self.price.clone(),
            auto_renews: self.auto_renews,
            title: self.title.clone(),
            title_key: self.title_key.clone(),
            description: self.description.clone(),
            description_key: self.description_key.clone(),
            short_description: self.short_description.clone(),
            short_description_key: self.short_description_key.clone(),
            highlighted_description: self.highlighted_description.clone(),
            highlighted_description_key: self.highlighted_description_key.clone(),
            capabilities,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Plan {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut wire = PlanWire::deserialize(deserializer)?;
        let premium = wire.capabilities.remove("premium").unwrap_or(false);
        Ok(Self {
            plan_key: wire.plan_key,
            platform_key: wire.platform_key,
            platform_product_id: wire.platform_product_id,
            platform_price_ids: wire.platform_price_ids,
            alias: wire.alias,
            period: wire.period,
            price: wire.price,
            auto_renews: wire.auto_renews,
            title: wire.title,
            title_key: wire.title_key,
            description: wire.description,
            description_key: wire.description_key,
            short_description: wire.short_description,
            short_description_key: wire.short_description_key,
            highlighted_description: wire.highlighted_description,
            highlighted_description_key: wire.highlighted_description_key,
            capabilities: Capabilities { premium },
            extra_capabilities: wire.capabilities,
        })
    }
}

impl Plan {
    /// Resolve a verified provider identifier to its configured product or price.
    pub fn matches_product(&self, id: &str) -> bool {
        !id.is_empty()
            && (self.platform_product_id == id
                || self.platform_price_ids.iter().any(|price| price == id))
    }

    /// Check any named capability flag on the plan (`"premium"` or custom keys).
    pub fn has_capability(&self, name: &str) -> bool {
        if name == "premium" {
            self.capabilities.premium
        } else {
            self.extra_capabilities.get(name).copied().unwrap_or(false)
        }
    }

    /// Set a custom boolean capability flag on this plan.
    pub fn with_capability(mut self, name: impl Into<String>, enabled: bool) -> Self {
        let name = name.into();
        if name == "premium" {
            self.capabilities.premium = enabled;
        } else {
            self.extra_capabilities.insert(name, enabled);
        }
        self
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
