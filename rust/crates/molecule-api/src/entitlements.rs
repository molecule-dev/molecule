//! Typed subscription levels and a stable entitlement violation payload.

use std::{fmt, sync::Arc};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};

pub const PLAN_CACHE_INVALIDATOR: Category<dyn PlanCacheInvalidator> =
    Category::new("entitlements-plan-cache");

/// A plan cache can opt into eviction after a committed billing change.
pub trait PlanCacheInvalidator: Send + Sync {
    fn invalidate(&self, user_id: &str);
}

pub fn invalidate_cached_plan(bonds: &Registry, user_id: &str) {
    if let Some(cache) = bonds.get(PLAN_CACHE_INVALIDATOR) {
        cache.invalidate(user_id);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tier<L> {
    pub plan_key: String,
    pub category: String,
    pub name: String,
    pub limits: L,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TierError {
    MissingDefault(String),
    MissingCategory { plan_key: String, category: String },
    RepeatedCategory(String),
}

impl fmt::Display for TierError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingDefault(key) => write!(out, "Default plan {key:?} is missing"),
            Self::MissingCategory { plan_key, category } => {
                write!(
                    out,
                    "Plan {plan_key:?} uses unknown tier category {category:?}"
                )
            }
            Self::RepeatedCategory(category) => {
                write!(out, "Tier category {category:?} is repeated")
            }
        }
    }
}

impl std::error::Error for TierError {}

pub struct Tiers<L> {
    tiers: IndexMap<String, Tier<L>>,
    default_index: usize,
    categories: IndexMap<String, ()>,
}

pub const fn category<L: 'static>() -> Category<Tiers<L>> {
    Category::new("entitlements")
}

pub fn provider<L: Send + Sync + 'static>(bonds: &Registry) -> Result<Arc<Tiers<L>>, MissingBond> {
    bonds.require(category())
}

/// Bond the tier registry for this application's limits type.
pub fn set_provider<L: Send + Sync + 'static>(
    bonds: &Registry,
    tiers: Arc<Tiers<L>>,
) -> Result<(), AlreadyBonded> {
    bonds.register(category(), tiers).map(|_| ())
}

pub fn has_provider<L: Send + Sync + 'static>(bonds: &Registry) -> bool {
    bonds.is_bonded(category::<L>())
}

impl<L> Tiers<L> {
    pub fn new(
        tiers: IndexMap<String, Tier<L>>,
        default_plan: &str,
        order: impl IntoIterator<Item = String>,
    ) -> Result<Self, TierError> {
        let default_index = tiers
            .get_index_of(default_plan)
            .ok_or_else(|| TierError::MissingDefault(default_plan.to_owned()))?;
        let mut categories = IndexMap::new();
        for name in order {
            if categories.contains_key(&name) {
                return Err(TierError::RepeatedCategory(name));
            }
            categories.insert(name, ());
        }
        for (key, tier) in &tiers {
            if !categories.contains_key(&tier.category) {
                return Err(TierError::MissingCategory {
                    plan_key: key.clone(),
                    category: tier.category.clone(),
                });
            }
        }
        Ok(Self {
            tiers,
            default_index,
            categories,
        })
    }

    pub fn find(&self, plan: Option<&str>) -> &Tier<L> {
        plan.and_then(|plan| self.tiers.get(plan))
            .unwrap_or_else(|| self.default_tier())
    }

    pub fn default_tier(&self) -> &Tier<L> {
        self.tiers
            .get_index(self.default_index)
            .expect("validated default tier")
            .1
    }

    pub fn all(&self) -> impl Iterator<Item = &Tier<L>> {
        self.tiers.values()
    }

    pub fn rank(&self, category: &str) -> Option<usize> {
        self.categories.get_index_of(category)
    }

    pub fn next(&self, category: &str) -> Option<&str> {
        let rank = self.rank(category)?;
        self.categories
            .get_index(rank + 1)
            .map(|(name, ())| name.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    Bounded(u64),
    Unlimited,
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitErrorPayload {
    pub error: String,
    pub limit_type: String,
    pub current_limit: u64,
    pub upgraded_limit: Option<u64>,
    pub current_tier: String,
    pub upgrade_tier: Option<String>,
    pub requires_signup: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<u64>,
}
