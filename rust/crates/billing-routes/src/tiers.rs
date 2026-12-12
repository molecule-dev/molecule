use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A billable or free plan. Declaration order sets the upgrade order.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TierDef<Limits = Map<String, Value>> {
    pub id: String,
    pub name: String,
    pub features: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_monthly: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_yearly: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stripe_price_id: Option<String>,
}

impl<Limits> TierDef<Limits> {
    pub fn is_free(&self) -> bool {
        self.price_monthly.unwrap_or_default() == 0 && self.price_yearly.unwrap_or_default() == 0
    }
}

/// Invalid catalog definitions or lookup keys.
#[derive(Debug, Eq, PartialEq)]
pub enum TierError {
    Empty,
    Duplicate(String),
    Unknown(String),
}

impl fmt::Display for TierError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => formatter.write_str("defineTiers: at least one tier is required."),
            Self::Duplicate(id) => write!(formatter, "defineTiers: duplicate tier id \"{id}\"."),
            Self::Unknown(id) => write!(formatter, "defineTiers: unknown tier id \"{id}\"."),
        }
    }
}

impl std::error::Error for TierError {}

/// Catalog validated once at startup and held in its declared upgrade order.
pub struct Tiers<Limits = Map<String, Value>> {
    tiers: Vec<TierDef<Limits>>,
    ranks: BTreeMap<String, usize>,
}

impl<Limits> Tiers<Limits> {
    pub fn new(tiers: Vec<TierDef<Limits>>) -> Result<Self, TierError> {
        if tiers.is_empty() {
            return Err(TierError::Empty);
        }
        let mut ranks = BTreeMap::new();
        for (index, tier) in tiers.iter().enumerate() {
            if ranks.insert(tier.id.clone(), index).is_some() {
                return Err(TierError::Duplicate(tier.id.clone()));
            }
        }
        Ok(Self { tiers, ranks })
    }

    pub fn get_pricing_tiers(&self) -> &[TierDef<Limits>] {
        &self.tiers
    }

    pub fn get_tier_by_id(&self, id: &str) -> Option<&TierDef<Limits>> {
        self.ranks.get(id).map(|index| &self.tiers[*index])
    }

    pub fn require_tier(&self, id: &str) -> Result<&TierDef<Limits>, TierError> {
        self.get_tier_by_id(id)
            .ok_or_else(|| TierError::Unknown(id.to_owned()))
    }

    pub fn tier_at_least(&self, id: &str, minimum: &str) -> bool {
        self.ranks
            .get(id)
            .zip(self.ranks.get(minimum))
            .is_some_and(|(rank, minimum)| rank >= minimum)
    }

    pub(crate) fn default_tier(&self) -> &TierDef<Limits> {
        &self.tiers[0]
    }

    pub(crate) fn includes_price(&self, id: &str) -> bool {
        self.tiers
            .iter()
            .any(|tier| tier.stripe_price_id.as_deref() == Some(id))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Period {
    Month,
    Year,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingPrice {
    pub period: Period,
    pub price: String,
    pub stripe_price_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub savings: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingTier<Limits = Map<String, Value>> {
    pub key: String,
    pub name: String,
    pub prices: Vec<PricingPrice>,
    pub limits: Limits,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub per_seat: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BillingStatus<Limits = Map<String, Value>> {
    pub plan_key: String,
    pub category: String,
    pub name: String,
    pub limits: Limits,
    pub is_free: bool,
}

impl<Limits: Clone + Default> TierDef<Limits> {
    pub(crate) fn status(&self) -> BillingStatus<Limits> {
        let is_free = self.is_free();
        BillingStatus {
            plan_key: self.id.clone(),
            category: if is_free {
                "free".to_owned()
            } else {
                self.id.clone()
            },
            name: self.name.clone(),
            limits: self.limits.clone().unwrap_or_default(),
            is_free,
        }
    }

    pub(crate) fn pricing(
        &self,
        formatter: impl FnOnce(u64, Period) -> String,
    ) -> PricingTier<Limits> {
        let (period, minor) = match (self.price_monthly, self.price_yearly) {
            (None, Some(yearly)) => (Period::Year, yearly),
            (monthly, _) => (Period::Month, monthly.unwrap_or_default()),
        };
        PricingTier {
            key: self.id.clone(),
            name: self.name.clone(),
            prices: vec![PricingPrice {
                period,
                price: formatter(minor, period),
                stripe_price_id: self.stripe_price_id.clone(),
                savings: None,
            }],
            limits: self.limits.clone().unwrap_or_default(),
            per_seat: None,
        }
    }
}

pub(crate) fn format_usd(minor: u64, period: Period) -> String {
    let suffix = match (minor, period) {
        (0, _) => "",
        (_, Period::Month) => "/mo",
        (_, Period::Year) => "/yr",
    };
    format!("{}{suffix}", format_amount(minor))
}

pub(crate) fn format_amount(minor: u64) -> String {
    let major = minor / 100;
    let fractional = minor % 100;
    if fractional == 0 {
        format!("${major}")
    } else {
        format!("${major}.{fractional:02}")
    }
}
