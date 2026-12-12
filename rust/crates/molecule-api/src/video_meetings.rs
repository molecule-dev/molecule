//! Scheduled video meetings with normalized provider options.

use std::{collections::BTreeMap, sync::Arc};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    bond::{Category, MissingBond, Registry},
    http::HttpError,
};

pub const VIDEO_MEETINGS: Category<dyn VideoMeetingsProvider> = Category::new("video-meetings");

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MeetingType {
    Instant,
    Scheduled,
    Recurring,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ListType {
    Instant,
    #[default]
    Scheduled,
    Recurring,
    Live,
    Upcoming,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Recording {
    None,
    Local,
    Cloud,
}

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_video: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub participant_video: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub join_before_host: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mute_upon_entry: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_room: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_recording: Option<Recording>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingFields {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_time: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agenda: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Settings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct CreateMeeting {
    pub topic: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<MeetingType>,
    #[serde(flatten)]
    pub fields: MeetingFields,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct UpdateMeeting {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(flatten)]
    pub fields: MeetingFields,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMeetings {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<ListType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_token: Option<String>,
}

/// Server-side meeting description. The host start URL and password are private.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meeting {
    pub id: String,
    pub topic: String,
    pub join_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meeting_code: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<MeetingType>,
    #[serde(flatten)]
    pub fields: MeetingFields,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingPage {
    pub meetings: Vec<Meeting>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_page_token: Option<String>,
}

#[async_trait]
pub trait VideoMeetingsProvider: Send + Sync {
    async fn create_meeting(
        &self,
        options: CreateMeeting,
        user_id: Option<&str>,
    ) -> Result<Meeting, HttpError>;

    async fn get_meeting(&self, meeting_id: &str) -> Result<Option<Meeting>, HttpError>;

    async fn update_meeting(
        &self,
        meeting_id: &str,
        patch: UpdateMeeting,
    ) -> Result<Meeting, HttpError>;

    async fn delete_meeting(&self, meeting_id: &str) -> Result<(), HttpError>;

    async fn list_meetings(
        &self,
        user_id: &str,
        options: ListMeetings,
    ) -> Result<MeetingPage, HttpError>;
}

/// Resolve the application's selected scheduled meeting provider.
pub fn provider(registry: &Registry) -> Result<Arc<dyn VideoMeetingsProvider>, MissingBond> {
    registry.require(VIDEO_MEETINGS)
}
