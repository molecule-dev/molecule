use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedItem {
    pub id: Uuid,
    pub resource_type: String,
    pub resource_id: String,
    pub user_id: Option<Uuid>,
    pub snapshot: Value,
    pub reason: Option<String>,
    pub trashed_at: String,
    pub expires_at: Option<String>,
    pub restored_at: Option<String>,
    pub restored_by: Option<Uuid>,
    pub purged_at: Option<String>,
}

impl TrashedItem {
    pub fn is_active(&self) -> bool {
        self.restored_at.is_none() && self.purged_at.is_none()
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashItem {
    pub resource_type: String,
    pub resource_id: String,
    pub snapshot: Value,
    pub user_id: Option<Uuid>,
    pub reason: Option<String>,
    pub ttl_ms: Option<u64>,
}

#[derive(Clone, Debug, Default)]
pub struct TrashFilter {
    pub resource_type: Option<String>,
    pub user_id: Option<Uuid>,
    pub include_inactive: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TrashPage {
    pub data: Vec<TrashedItem>,
    pub total: u64,
    pub limit: NonZeroU32,
    pub offset: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub trashed_item: TrashedItem,
    pub callback_succeeded: bool,
}
