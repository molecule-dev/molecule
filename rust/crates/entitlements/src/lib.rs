//! Application-scoped plan caching and Axum entitlement gates.

mod cache;
mod guards;

pub use cache::{
    CacheError, CacheOptions, DatabasePlanReader, PlanCache, PlanReader, PlanResolver, PlanState,
    StoredPlan,
};
pub use guards::{Access, Gate, LimitErrorOptions, LimitRule, Usage, build_limit_error};
