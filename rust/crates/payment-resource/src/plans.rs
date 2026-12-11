use std::sync::RwLock;

use chrono::{Datelike, Days, NaiveDateTime, Utc};
use indexmap::IndexMap;
use molecule_api::payments::{Capabilities, Plan, PlanAlias, PlanPeriod, PlanService};

/// Ordered plan registration with immutable snapshots for readers.
pub struct Plans(RwLock<IndexMap<String, Plan>>);

impl Plans {
    /// Build a registry with the standard free, Stripe, Apple and Google plans.
    pub fn defaults(production: bool) -> Self {
        Self::new(defaults(production))
    }

    /// Build the default plan registry using `NODE_ENV == "production"`.
    pub fn from_env() -> Self {
        Self::defaults(std::env::var("NODE_ENV").as_deref() == Ok("production"))
    }

    /// Start with the provided custom plans in their declaration order.
    pub fn new(entries: Vec<Plan>) -> Self {
        let plans = Self(RwLock::new(IndexMap::new()));
        plans.register(entries);
        plans
    }
}

impl PlanService for Plans {
    fn find(&self, key: &str) -> Option<Plan> {
        self.0
            .read()
            .expect("plan registry lock poisoned")
            .get(key)
            .cloned()
    }

    fn all(&self) -> Vec<Plan> {
        self.0
            .read()
            .expect("plan registry lock poisoned")
            .values()
            .cloned()
            .collect()
    }

    fn register(&self, entries: Vec<Plan>) {
        let mut plans = self.0.write().expect("plan registry lock poisoned");
        for plan in entries {
            plans.insert(plan.plan_key.clone(), plan);
        }
    }
}

/// Default free (no-platform) subscription plan.
pub fn free_plan() -> Plan {
    Plan {
        title: "Free".to_owned(),
        title_key: Some("payment.plan.free.title".to_owned()),
        description: "Certain features are limited. Upgrade your plan to unlock premium features."
            .to_owned(),
        description_key: Some("payment.plan.free.description".to_owned()),
        short_description: Some("Limited features and usage.".to_owned()),
        short_description_key: Some("payment.plan.free.shortDescription".to_owned()),
        ..Plan::default()
    }
}

/// Default Stripe monthly plan.
pub fn stripe_monthly(production: bool) -> Plan {
    paid(
        "stripe",
        if production {
            "price_prod_id"
        } else {
            "price_test_id"
        },
        "$5",
        false,
    )
}

/// Default Stripe yearly plan.
pub fn stripe_yearly(production: bool) -> Plan {
    paid(
        "stripe",
        if production {
            "price_prod_id"
        } else {
            "price_test_id"
        },
        "$55",
        true,
    )
}

/// Default Apple monthly plan.
pub fn apple_monthly() -> Plan {
    paid("apple", "molecule_monthly_early_adopter", "$5.99", false)
}

/// Default Apple yearly plan.
pub fn apple_yearly() -> Plan {
    paid("apple", "molecule_yearly_early_adopter", "$64.99", true)
}

/// Default Google monthly plan.
pub fn google_monthly() -> Plan {
    paid("google", "monthly_early_adopter", "$5.99", false)
}

/// Default Google yearly plan.
pub fn google_yearly() -> Plan {
    paid("google", "yearly_early_adopter", "$64.99", true)
}

fn defaults(production: bool) -> Vec<Plan> {
    vec![
        free_plan(),
        stripe_monthly(production),
        stripe_yearly(production),
        apple_monthly(),
        apple_yearly(),
        google_monthly(),
        google_yearly(),
    ]
}

fn paid(platform: &str, product: &str, price: &str, yearly: bool) -> Plan {
    let (label, title_key, alias, period) = if yearly {
        (
            "Yearly",
            "payment.plan.yearly.title",
            PlanAlias::Yearly,
            PlanPeriod::Year,
        )
    } else {
        (
            "Monthly",
            "payment.plan.monthly.title",
            PlanAlias::Monthly,
            PlanPeriod::Month,
        )
    };
    Plan {
        plan_key: format!("{platform}{label}"),
        platform_key: platform.to_owned(),
        platform_product_id: product.to_owned(),
        alias,
        period,
        price: price.to_owned(),
        auto_renews: Some(true),
        title: label.to_owned(),
        title_key: Some(title_key.to_owned()),
        description: "Premium features and unlimited usage.".to_owned(),
        description_key: Some("payment.plan.premium.description".to_owned()),
        highlighted_description: yearly.then(|| "Get one month free, every year.".to_owned()),
        highlighted_description_key: yearly
            .then(|| "payment.plan.yearly.highlightedDescription".to_owned()),
        capabilities: Capabilities { premium: true },
        ..Plan::default()
    }
}

/// Annual or monthly billing duration in milliseconds, relative to a UTC date.
pub fn period_time_at(period: PlanPeriod, date: NaiveDateTime) -> Option<i64> {
    if period == PlanPeriod::None {
        return Some(0);
    }
    let following_year = date.year().checked_add(1)?;
    let next = date.with_year(following_year).or_else(|| {
        if date.month() == 2 && date.day() == 29 {
            date.with_day(28)?
                .with_year(following_year)?
                .checked_add_days(Days::new(1))
        } else {
            None
        }
    })?;
    let year = (next - date).num_milliseconds();
    Some(match period {
        PlanPeriod::Month => (year + 6) / 12,
        _ => year,
    })
}

/// Current annual or monthly billing duration in milliseconds, using UTC.
pub fn period_time(period: PlanPeriod) -> i64 {
    period_time_at(period, Utc::now().naive_utc())
        .expect("system time is inside the supported date range")
}
