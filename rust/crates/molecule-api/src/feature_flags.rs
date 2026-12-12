//! Feature flag storage, rule targeting, and deterministic rollout evaluation.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::bond::{AlreadyBonded, Category, MissingBond, Registry};
use crate::database::DatabaseError;
use crate::i18n::{TranslateOptions, translate};

/// The application feature flag provider.
pub const FEATURE_FLAGS: Category<dyn FeatureFlagProvider> = Category::new("feature-flags");

/// A checked rollout percentage from zero through one hundred.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(try_from = "f64")]
pub struct Percentage(f64);

impl Percentage {
    /// Return the percentage as a number for storage or display.
    pub fn get(self) -> f64 {
        self.0
    }
}

impl TryFrom<f64> for Percentage {
    type Error = FeatureFlagError;

    fn try_from(value: f64) -> Result<Self, Self::Error> {
        if !(0.0..=100.0).contains(&value) {
            return Err(FeatureFlagError::InvalidPercentage);
        }
        Ok(Self(value))
    }
}

/// Targeting comparisons and their associated operands.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "operator", content = "value", rename_all = "camelCase")]
pub enum Predicate {
    Eq(Value),
    Neq(Value),
    In(Vec<Value>),
    NotIn(Vec<Value>),
    Gt(f64),
    Lt(f64),
}

/// A context attribute and one targeting comparison.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Rule {
    pub attribute: String,
    #[serde(flatten)]
    pub predicate: Predicate,
}

/// Known user and attributes for a targeting evaluation.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Context {
    pub user_id: Option<String>,
    pub attributes: Map<String, Value>,
}

/// User-supplied feature flag data.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
pub struct Definition {
    pub name: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<Rule>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percentage: Option<Percentage>,
}

/// Persisted definition and timestamps.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Flag {
    #[serde(flatten)]
    pub definition: Definition,
    pub created_at: String,
    pub updated_at: String,
}

/// Feature flag errors with inspectable database classifications.
#[derive(Debug)]
pub enum FeatureFlagError {
    InvalidPercentage,
    Missing,
    ProviderNotConfigured {
        message: String,
        source: MissingBond,
    },
    Database(DatabaseError),
}

impl fmt::Display for FeatureFlagError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPercentage => {
                formatter.write_str("rollout percentage must be between zero and one hundred")
            }
            Self::Missing => formatter.write_str("feature flag was not found"),
            Self::ProviderNotConfigured { message, .. } => formatter.write_str(message),
            Self::Database(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for FeatureFlagError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::ProviderNotConfigured { source, .. } => Some(source),
            Self::Database(error) => Some(error),
            _ => None,
        }
    }
}

impl From<DatabaseError> for FeatureFlagError {
    fn from(error: DatabaseError) -> Self {
        Self::Database(error)
    }
}

/// Swappable storage for flag definitions and their evaluations.
#[async_trait]
pub trait FeatureFlagProvider: Send + Sync {
    async fn get_flag(&self, name: &str) -> Result<Option<Flag>, FeatureFlagError>;
    async fn set_flag(&self, flag: Definition) -> Result<Flag, FeatureFlagError>;
    async fn get_all_flags(&self) -> Result<Vec<Flag>, FeatureFlagError>;
    async fn delete_flag(&self, name: &str) -> Result<(), FeatureFlagError>;
    async fn evaluate_for_user(
        &self,
        user: &str,
        names: &[String],
    ) -> Result<BTreeMap<String, bool>, FeatureFlagError>;

    /// Evaluate one flag and treat an unknown name as disabled.
    async fn is_enabled(
        &self,
        name: &str,
        context: Option<&Context>,
    ) -> Result<bool, FeatureFlagError> {
        Ok(self
            .get_flag(name)
            .await?
            .is_some_and(|flag| evaluate(&flag.definition, context)))
    }
}

/// Feature flag operations use the active provider in the application's registry.
pub struct FeatureFlagsClient<'a>(&'a Registry);

impl<'a> FeatureFlagsClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(FEATURE_FLAGS);
        Self(registry)
    }

    pub fn set_provider(
        &self,
        provider: Arc<dyn FeatureFlagProvider>,
    ) -> Result<(), AlreadyBonded> {
        self.0.register(FEATURE_FLAGS, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(FEATURE_FLAGS)
    }

    pub fn provider(&self) -> Result<Arc<dyn FeatureFlagProvider>, FeatureFlagError> {
        self.0.require(FEATURE_FLAGS).map_err(|source| FeatureFlagError::ProviderNotConfigured {
            message: translate(self.0, "featureFlags.error.noProvider", None, TranslateOptions {
                default_value: Some("Feature flag provider not configured. Bond one first using bond('feature-flags', provider)."),
                ..TranslateOptions::default()
            }),
            source,
        })
    }

    pub async fn is_enabled(
        &self,
        flag: &str,
        context: Option<&Context>,
    ) -> Result<bool, FeatureFlagError> {
        self.provider()?.is_enabled(flag, context).await
    }

    pub async fn get_flag(&self, flag: &str) -> Result<Option<Flag>, FeatureFlagError> {
        self.provider()?.get_flag(flag).await
    }

    pub async fn set_flag(&self, flag: Definition) -> Result<Flag, FeatureFlagError> {
        self.provider()?.set_flag(flag).await
    }

    pub async fn get_all_flags(&self) -> Result<Vec<Flag>, FeatureFlagError> {
        self.provider()?.get_all_flags().await
    }

    pub async fn delete_flag(&self, flag: &str) -> Result<(), FeatureFlagError> {
        self.provider()?.delete_flag(flag).await
    }

    pub async fn evaluate_for_user(
        &self,
        user: &str,
        names: Option<&[String]>,
    ) -> Result<BTreeMap<String, bool>, FeatureFlagError> {
        self.provider()?
            .evaluate_for_user(user, names.unwrap_or_default())
            .await
    }
}

/// Evaluate global enablement, targeting, and the optional rollout, in order.
pub fn evaluate(flag: &Definition, context: Option<&Context>) -> bool {
    if !flag.enabled {
        return false;
    }
    let Some(context) = context else {
        return true;
    };
    if flag.rules.as_ref().is_some_and(|rules| {
        !rules
            .iter()
            .all(|rule| matches_rule(rule, &context.attributes))
    }) {
        return false;
    }
    match (flag.percentage, context.user_id.as_deref()) {
        (Some(percentage), Some(user)) if !user.is_empty() => {
            f64::from(rollout_bucket(user, &flag.name)) < percentage.get()
        }
        _ => true,
    }
}

/// Reproduce the TypeScript provider's deterministic UTF-16 rollout bucket.
pub fn rollout_bucket(user: &str, flag: &str) -> u32 {
    let hash = format!("{user}:{flag}")
        .encode_utf16()
        .fold(0_i32, |hash, value| {
            hash.wrapping_mul(31).wrapping_add(i32::from(value))
        });
    hash.unsigned_abs() % 100
}

fn matches_rule(rule: &Rule, attributes: &Map<String, Value>) -> bool {
    let actual = attributes.get(&rule.attribute);
    match &rule.predicate {
        Predicate::Eq(value) => same(actual, value),
        Predicate::Neq(value) => !same(actual, value),
        Predicate::In(values) => values.iter().any(|value| same(actual, value)),
        Predicate::NotIn(values) => values.iter().all(|value| !same(actual, value)),
        Predicate::Gt(limit) => actual
            .and_then(Value::as_f64)
            .is_some_and(|value| value > *limit),
        Predicate::Lt(limit) => actual
            .and_then(Value::as_f64)
            .is_some_and(|value| value < *limit),
    }
}

fn same(actual: Option<&Value>, expected: &Value) -> bool {
    let Some(actual) = actual else {
        return false;
    };
    match expected {
        Value::Array(_) | Value::Object(_) => false,
        Value::Number(_) => actual.as_f64() == expected.as_f64(),
        _ => actual == expected,
    }
}
