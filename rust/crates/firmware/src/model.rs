use serde::{Deserialize, Deserializer, Serialize, de::Error};
use serde_json::Value;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactStatus {
    Draft,
    Published,
    Deprecated,
}

impl ArtifactStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Published => "published",
            Self::Deprecated => "deprecated",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RolloutStrategy {
    #[default]
    Immediate,
    Canary,
    Gradual,
}

impl RolloutStrategy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Immediate => "immediate",
            Self::Canary => "canary",
            Self::Gradual => "gradual",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RolloutStatus {
    Pending,
    Active,
    Completed,
    Failed,
    Canceled,
}

impl RolloutStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Active => "active",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Canceled => "canceled",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

impl TaskStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::InProgress => "in_progress",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }

    pub const fn terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Artifact {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub version: String,
    pub device_type: String,
    pub release_notes: String,
    pub download_url: Option<String>,
    pub checksum: Option<String>,
    pub file_size: u64,
    pub status: ArtifactStatus,
    pub released_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rollout {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub firmware_id: Uuid,
    pub fleet_id: Option<Uuid>,
    pub device_ids: Vec<Uuid>,
    pub strategy: RolloutStrategy,
    pub status: RolloutStatus,
    pub target_count: u32,
    pub completed_count: u32,
    pub failed_count: u32,
    pub progress_percent: u32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Copy)]
pub struct DeviceIdentity {
    pub device_id: Uuid,
    pub owner_id: Uuid,
}

#[derive(Deserialize)]
pub struct CreateArtifact {
    pub version: String,
    pub device_type: String,
    #[serde(default)]
    pub release_notes: String,
    pub download_url: Option<String>,
    pub checksum: Option<String>,
    #[serde(default, deserialize_with = "size")]
    pub file_size: u64,
}

#[derive(Default, Deserialize)]
pub struct UpdateArtifact {
    #[serde(default, deserialize_with = "present")]
    pub release_notes: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub download_url: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub checksum: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_size")]
    pub file_size: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    pub status: Option<ArtifactStatus>,
}

#[derive(Deserialize)]
pub struct CreateRollout {
    pub firmware_id: String,
    #[serde(default)]
    pub device_ids: Vec<String>,
    pub fleet_id: Option<String>,
    #[serde(default)]
    pub strategy: RolloutStrategy,
}

#[derive(Deserialize)]
pub struct DeviceReport {
    pub status: TaskStatus,
    pub error_message: Option<String>,
}

fn size<'de, D: Deserializer<'de>>(decoder: D) -> Result<u64, D::Error> {
    let value = Value::deserialize(decoder)?;
    let size = match value {
        Value::Number(value) => value
            .as_u64()
            .or_else(|| value.as_f64().and_then(float_size)),
        Value::String(value) => {
            let text = value.trim();
            if text.is_empty() {
                Some(0)
            } else {
                text.parse()
                    .ok()
                    .or_else(|| text.parse::<f64>().ok().and_then(float_size))
            }
        }
        Value::Null | Value::Bool(false) => Some(0),
        Value::Bool(true) => Some(1),
        _ => None,
    };
    size.filter(|value| i64::try_from(*value).is_ok())
        .ok_or_else(|| D::Error::custom("file size must be a nonnegative 64-bit integer"))
}

fn float_size(value: f64) -> Option<u64> {
    (value.fract() == 0.0 && (0.0..(i64::MAX as f64)).contains(&value)).then_some(value as u64)
}

fn present_size<'de, D: Deserializer<'de>>(decoder: D) -> Result<Option<u64>, D::Error> {
    size(decoder).map(Some)
}

fn present<'de, D, T>(decoder: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(decoder).map(Some)
}
