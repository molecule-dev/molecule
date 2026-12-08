use std::num::NonZeroU32;

use molecule_api::data_store::Page;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A private discussion owned by its creator.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: Uuid,
    pub title: String,
    pub creator_id: Uuid,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub closed: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub user_id: Uuid,
    pub body: String,
    pub edited_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadStatus {
    pub thread_id: Uuid,
    pub user_id: Uuid,
    pub last_read_message_id: Uuid,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct Paginated<T> {
    pub data: Vec<T>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

pub struct ThreadQuery {
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    pub closed: Option<bool>,
    pub page: Page,
}

impl Default for ThreadQuery {
    fn default() -> Self {
        Self {
            resource_type: None,
            resource_id: None,
            closed: None,
            page: Page {
                limit: NonZeroU32::new(20).expect("nonzero thread page limit"),
                offset: 0,
            },
        }
    }
}

#[derive(Clone, Debug)]
pub struct NewThread {
    pub title: String,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ThreadUpdate {
    pub title: Option<String>,
    pub closed: Option<bool>,
}
