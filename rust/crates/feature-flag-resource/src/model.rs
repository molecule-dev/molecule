use std::num::NonZeroU32;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use uuid::Uuid;

/// Allowed value types for a feature flag, matching `@molecule/api-resource-feature-flag`'s `FLAG_TYPES`.
pub const FLAG_TYPES: [FlagType; 4] = [
    FlagType::Boolean,
    FlagType::Multivariate,
    FlagType::String,
    FlagType::Number,
];

/// Allowed lifecycle states for a feature flag, matching `@molecule/api-resource-feature-flag`'s `FLAG_STATES`.
pub const FLAG_STATES: [FlagState; 4] = [
    FlagState::On,
    FlagState::Off,
    FlagState::Killed,
    FlagState::Scheduled,
];

/// A kind of value served by a flag.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FlagType {
    #[default]
    Boolean,
    Multivariate,
    String,
    Number,
}

impl FlagType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Boolean => "boolean",
            Self::Multivariate => "multivariate",
            Self::String => "string",
            Self::Number => "number",
        }
    }
}

/// The lifecycle state of one flag.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FlagState {
    On,
    #[default]
    Off,
    Killed,
    Scheduled,
}

impl FlagState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
            Self::Killed => "killed",
            Self::Scheduled => "scheduled",
        }
    }
}

/// The stored definition returned by the administrative API.
#[derive(Debug, Deserialize, Serialize)]
pub struct Flag {
    pub id: Uuid,
    pub user_id: Uuid,
    pub project_id: Option<Uuid>,
    pub key: String,
    pub name: String,
    pub description: Option<String>,
    pub flag_type: FlagType,
    pub default_value: Value,
    pub rollout_percentage: u8,
    pub is_enabled: bool,
    pub state: FlagState,
    pub environment: String,
    pub stale_days: u16,
    pub created_at: String,
    pub updated_at: String,
}

/// Definition fields accepted when creating a flag.
#[derive(Debug, Deserialize)]
pub struct CreateFlag {
    #[serde(default, deserialize_with = "present")]
    pub project_id: Option<Uuid>,
    pub key: String,
    pub name: String,
    #[serde(default, deserialize_with = "present")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub flag_type: Option<FlagType>,
    pub default_value: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    pub rollout_percentage: Option<u8>,
    #[serde(default, deserialize_with = "present")]
    pub is_enabled: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub environment: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub stale_days: Option<u16>,
}

/// Mutable flag fields. A present null default value is stored as JSON null.
#[derive(Debug, Default, Deserialize)]
pub struct PatchFlag {
    #[serde(default, deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub default_value: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    pub rollout_percentage: Option<u8>,
    #[serde(default, deserialize_with = "present")]
    pub is_enabled: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub state: Option<FlagState>,
    #[serde(default, deserialize_with = "present")]
    pub environment: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub stale_days: Option<u16>,
}

fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    value: D,
) -> Result<Option<T>, D::Error> {
    Ok(Some(T::deserialize(value)?))
}

/// Page number and available filters for the caller's flags.
#[derive(Debug)]
pub struct FlagQuery {
    pub page: NonZeroU32,
    pub limit: NonZeroU32,
    pub project_id: Option<Uuid>,
    pub environment: Option<String>,
    pub state: Option<FlagState>,
}

impl Default for FlagQuery {
    fn default() -> Self {
        Self {
            page: NonZeroU32::MIN,
            limit: NonZeroU32::new(50).expect("fixed limit is positive"),
            project_id: None,
            environment: None,
            state: None,
        }
    }
}

/// A page and total of rows belonging to the authenticated user.
#[derive(Debug, Serialize)]
pub struct FlagPage {
    pub data: Vec<Flag>,
    pub total: u64,
    pub page: u32,
    pub limit: u32,
}

/// One targeting rule stored for a flag.
#[derive(Debug, Deserialize, Serialize)]
pub struct Rule {
    pub id: Uuid,
    pub flag_id: Uuid,
    pub attribute: String,
    pub operator: String,
    pub value: Value,
    pub serve_value: Value,
    pub priority: u16,
    pub description: Option<String>,
    pub created_at: String,
}

/// Targeting rule fields accepted by the administrative API.
#[derive(Debug, Deserialize)]
pub struct CreateRule {
    pub attribute: String,
    pub operator: String,
    pub value: Option<Value>,
    pub serve_value: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    pub priority: Option<u16>,
    #[serde(default, deserialize_with = "present")]
    pub description: Option<String>,
}
