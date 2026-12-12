use std::time::Duration;

use async_trait::async_trait;
use chrono::DateTime;
use http::{Method, StatusCode, header};
use molecule_api::{
    http::HttpError,
    secrets::SecretValue,
    video_rooms::{
        CreateMeetingTokenOptions, CreateRoomOptions, Privacy, Recording, RecordingStatus, Room,
        RoomCreated, VideoRoomError, VideoRoomsProvider,
    },
};
use molecule_api_http::{ServiceClient, accepted, ai_transport::secure_endpoint, json, send};
use serde::{Deserialize, Deserializer, Serialize};
use url::Url;

pub struct DailyConfig {
    pub base_url: String,
    pub timeout: Duration,
}

impl Default for DailyConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.daily.co/v1".to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Daily(ServiceClient);

impl Daily {
    pub fn new(key: &str, config: DailyConfig) -> Result<Self, VideoRoomError> {
        if key.is_empty() {
            return Err(VideoRoomError::MissingCredential("DAILY_CO_API_KEY"));
        }
        let base = Url::parse(&config.base_url).map_err(|_| HttpError::InvalidConfiguration)?;
        if !secure_endpoint(&base) {
            return Err(HttpError::InvalidConfiguration.into());
        }
        Ok(Self(ServiceClient::new(
            base.as_str(),
            Some((header::AUTHORIZATION, format!("Bearer {key}"))),
            config.timeout,
        )?))
    }

    pub fn from_env() -> Result<Self, VideoRoomError> {
        Self::new(
            &std::env::var("DAILY_CO_API_KEY").unwrap_or_default(),
            DailyConfig::default(),
        )
    }
}

#[derive(Default, Deserialize, Serialize)]
struct Properties {
    #[serde(skip_serializing_if = "Option::is_none")]
    exp: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_participants: Option<u32>,
    #[serde(
        default,
        deserialize_with = "explicit_recording_setting",
        skip_serializing_if = "Option::is_none"
    )]
    enable_recording: Option<Option<String>>,
}

fn explicit_recording_setting<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(Some)
}

impl Properties {
    fn is_empty(&self) -> bool {
        self.exp.is_none() && self.max_participants.is_none() && self.enable_recording.is_none()
    }
}

#[derive(Serialize)]
struct CreateWire<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    privacy: Option<Privacy>,
    #[serde(skip_serializing_if = "Properties::is_empty")]
    properties: Properties,
}

#[derive(Deserialize)]
struct RoomWire {
    name: String,
    url: String,
    privacy: Option<Privacy>,
    config: Option<Properties>,
}

impl From<RoomWire> for Room {
    fn from(room: RoomWire) -> Self {
        let config = room.config.unwrap_or_default();
        Self {
            name: room.name,
            url: room.url,
            privacy: room.privacy,
            expires_at: config.exp.and_then(|ts| DateTime::from_timestamp(ts, 0)),
            max_participants: config.max_participants,
            recording: config
                .enable_recording
                .map(|mode| mode.is_some_and(|value| value != "off")),
        }
    }
}

#[derive(Serialize)]
struct TokenProperties<'a> {
    room_name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_owner: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_name: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exp: Option<i64>,
}

#[derive(Serialize)]
struct TokenRequest<'a> {
    properties: TokenProperties<'a>,
}

#[derive(Deserialize)]
struct TokenResponse {
    token: String,
}

#[derive(Deserialize)]
struct RecordingsResponse {
    data: Option<Vec<RecordingWire>>,
}

#[derive(Deserialize)]
struct RecordingWire {
    id: String,
    room_name: String,
    start_ts: Option<i64>,
    duration: Option<f64>,
    status: Option<String>,
    download_link: Option<String>,
}

impl From<RecordingWire> for Recording {
    fn from(recording: RecordingWire) -> Self {
        Self {
            id: recording.id,
            room_name: recording.room_name,
            started_at: recording
                .start_ts
                .and_then(|ts| DateTime::from_timestamp(ts, 0)),
            duration: recording.duration,
            status: recording.status.as_deref().map(|status| match status {
                "finished" | "ready" => RecordingStatus::Ready,
                "failed" | "canceled" => RecordingStatus::Failed,
                "deleted" => RecordingStatus::Deleted,
                _ => RecordingStatus::Processing,
            }),
            download_url: recording.download_link,
        }
    }
}

#[async_trait]
impl VideoRoomsProvider for Daily {
    async fn create_room(
        &self,
        options: &CreateRoomOptions,
    ) -> Result<RoomCreated, VideoRoomError> {
        let request = CreateWire {
            name: options.name.as_deref(),
            privacy: options.privacy,
            properties: Properties {
                exp: options.expires_at.map(|date| date.timestamp()),
                max_participants: options.max_participants,
                enable_recording: options
                    .recording
                    .map(|enabled| enabled.then(|| "cloud".to_owned())),
            },
        };
        let request = self.0.request(Method::POST, &["rooms"])?.json(&request);
        let room: RoomWire = json(accepted(send(request).await?)?).await?;
        let mut room: Room = room.into();
        if options.recording == Some(false) && room.recording.is_none() {
            room.recording = Some(false);
        }
        Ok(RoomCreated { room, token: None })
    }

    async fn delete_room(&self, name: &str) -> Result<(), VideoRoomError> {
        let response = send(self.0.request(Method::DELETE, &["rooms", name])?).await?;
        if response.status() != StatusCode::NOT_FOUND {
            accepted(response)?;
        }
        Ok(())
    }

    async fn get_room(&self, name: &str) -> Result<Option<Room>, VideoRoomError> {
        let response = send(self.0.request(Method::GET, &["rooms", name])?).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let room: RoomWire = json(accepted(response)?).await?;
        Ok(Some(room.into()))
    }

    async fn create_meeting_token(
        &self,
        room_name: &str,
        options: &CreateMeetingTokenOptions,
    ) -> Result<SecretValue, VideoRoomError> {
        let request = TokenRequest {
            properties: TokenProperties {
                room_name,
                is_owner: options.is_owner,
                user_name: options.user_name.as_deref(),
                exp: options.expires_at.map(|date| date.timestamp()),
            },
        };
        let request = self
            .0
            .request(Method::POST, &["meeting-tokens"])?
            .json(&request);
        let token: TokenResponse = json(accepted(send(request).await?)?).await?;
        if token.token.is_empty() {
            return Err(HttpError::InvalidResponse.into());
        }
        Ok(SecretValue::new(token.token))
    }

    async fn list_recordings(&self, room_name: &str) -> Result<Vec<Recording>, VideoRoomError> {
        let request = self
            .0
            .request(Method::GET, &["recordings"])?
            .query(&[("room_name", room_name)]);
        let response: RecordingsResponse = json(accepted(send(request).await?)?).await?;
        Ok(response
            .data
            .unwrap_or_default()
            .into_iter()
            .map(Into::into)
            .collect())
    }
}
