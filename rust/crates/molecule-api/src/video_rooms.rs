//! Shared room lifecycle, scoped joining credentials and recording contracts.

use std::{error::Error, fmt};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize, Serializer};

use crate::{
    bond::Category, http::HttpError, secrets::SecretValue, timestamp::serialize_optional_iso_millis,
};

pub const VIDEO_ROOMS: Category<dyn VideoRoomsProvider> = Category::new("video-rooms");

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Privacy {
    #[default]
    Public,
    Private,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(
        default,
        serialize_with = "serialize_optional_iso_millis",
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_participants: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recording: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub privacy: Option<Privacy>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub name: String,
    pub url: String,
    #[serde(
        default,
        serialize_with = "serialize_optional_iso_millis",
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_participants: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recording: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub privacy: Option<Privacy>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RoomCreated {
    #[serde(flatten)]
    pub room: Room,
    #[serde(
        serialize_with = "serialize_token",
        skip_serializing_if = "Option::is_none"
    )]
    pub token: Option<SecretValue>,
}

// A created room is an explicit wire response for its creator. Debug still
// uses SecretValue's redaction and individual tokens require explicit exposure.
fn serialize_token<S: Serializer>(token: &Option<SecretValue>, out: S) -> Result<S::Ok, S::Error> {
    token.as_ref().map(SecretValue::expose).serialize(out)
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMeetingTokenOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_owner: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_name: Option<String>,
    #[serde(
        default,
        serialize_with = "serialize_optional_iso_millis",
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RecordingStatus {
    Processing,
    Ready,
    Failed,
    Deleted,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recording {
    pub id: String,
    pub room_name: String,
    #[serde(
        default,
        serialize_with = "serialize_optional_iso_millis",
        skip_serializing_if = "Option::is_none"
    )]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<RecordingStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum VideoRoomError {
    Transport(HttpError),
    MissingCredential(&'static str),
    UnsupportedPublicRoom,
    MissingRecordingOutput,
    TokenSigningFailed,
}

impl From<HttpError> for VideoRoomError {
    fn from(error: HttpError) -> Self {
        Self::Transport(error)
    }
}

impl fmt::Display for VideoRoomError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(error) => error.fmt(out),
            Self::MissingCredential(name) => write!(out, "Required setting '{name}' is missing."),
            Self::UnsupportedPublicRoom => {
                out.write_str("LiveKit requires a token for every room join.")
            }
            Self::MissingRecordingOutput => {
                out.write_str("LiveKit recording requires an egress output.")
            }
            Self::TokenSigningFailed => out.write_str("Failed to sign a room token."),
        }
    }
}

impl Error for VideoRoomError {}

#[async_trait]
pub trait VideoRoomsProvider: Send + Sync {
    async fn create_room(&self, options: &CreateRoomOptions)
    -> Result<RoomCreated, VideoRoomError>;
    async fn delete_room(&self, name: &str) -> Result<(), VideoRoomError>;
    async fn get_room(&self, name: &str) -> Result<Option<Room>, VideoRoomError>;
    async fn create_meeting_token(
        &self,
        room_name: &str,
        options: &CreateMeetingTokenOptions,
    ) -> Result<SecretValue, VideoRoomError>;
    async fn list_recordings(&self, room_name: &str) -> Result<Vec<Recording>, VideoRoomError>;
}
