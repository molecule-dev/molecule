use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use http::{Method, StatusCode, header};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use molecule_api::{
    http::HttpError,
    secrets::SecretValue,
    video_rooms::{
        CreateMeetingTokenOptions, CreateRoomOptions, Privacy, Recording, RecordingStatus, Room,
        RoomCreated, VideoRoomError, VideoRoomsProvider,
    },
};
use molecule_api_http::{
    Incoming, ServiceClient, accepted, ai_transport::secure_endpoint, json, send,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json as wire};
use url::Url;
use uuid::Uuid;

const DEFAULT_TOKEN_TTL: u32 = 6 * 60 * 60;
const SERVICE_TOKEN_TTL: i64 = 10 * 60;
const ROOM_SERVICE: &str = "livekit.RoomService";
const EGRESS_SERVICE: &str = "livekit.Egress";

type RecordingFactory = dyn Fn(&str) -> Map<String, Value> + Send + Sync;

pub enum RecordingOutput {
    Fixed(Map<String, Value>),
    PerRoom(Arc<RecordingFactory>),
}

impl RecordingOutput {
    fn resolve(&self, name: &str) -> Map<String, Value> {
        match self {
            Self::Fixed(value) => value.clone(),
            Self::PerRoom(factory) => factory(name),
        }
    }
}

pub struct LiveKitConfig {
    pub host: String,
    pub timeout: Duration,
    pub default_token_ttl: u32,
    pub recording_egress: Option<RecordingOutput>,
}

impl LiveKitConfig {
    pub fn new(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            timeout: Duration::from_secs(10),
            default_token_ttl: DEFAULT_TOKEN_TTL,
            recording_egress: None,
        }
    }
}

pub struct LiveKit {
    client: ServiceClient,
    join_url: String,
    api_key: String,
    signer: EncodingKey,
    default_token_ttl: u32,
    recording_egress: Option<RecordingOutput>,
}

impl LiveKit {
    pub fn new(api_key: &str, secret: &str, config: LiveKitConfig) -> Result<Self, VideoRoomError> {
        if api_key.is_empty() {
            return Err(VideoRoomError::MissingCredential("LIVEKIT_API_KEY"));
        }
        if secret.is_empty() {
            return Err(VideoRoomError::MissingCredential("LIVEKIT_API_SECRET"));
        }
        if config.host.is_empty() {
            return Err(VideoRoomError::MissingCredential("LIVEKIT_URL"));
        }
        if config.default_token_ttl == 0 {
            return Err(HttpError::InvalidConfiguration.into());
        }
        let (http, join_url) = urls(&config.host)?;
        Ok(Self {
            client: ServiceClient::new(http.as_str(), None, config.timeout)?,
            join_url,
            api_key: api_key.to_owned(),
            signer: EncodingKey::from_secret(secret.as_bytes()),
            default_token_ttl: config.default_token_ttl,
            recording_egress: config.recording_egress,
        })
    }

    pub fn from_env() -> Result<Self, VideoRoomError> {
        Self::new(
            &std::env::var("LIVEKIT_API_KEY").unwrap_or_default(),
            &std::env::var("LIVEKIT_API_SECRET").unwrap_or_default(),
            LiveKitConfig::new(std::env::var("LIVEKIT_URL").unwrap_or_default()),
        )
    }

    fn token(
        &self,
        now: i64,
        ttl: i64,
        subject: Option<&str>,
        name: Option<&str>,
        video: Value,
    ) -> Result<SecretValue, VideoRoomError> {
        let claims = Claims {
            iss: &self.api_key,
            sub: subject,
            name,
            nbf: now,
            exp: now + ttl,
            video,
        };
        let mut header = Header::new(Algorithm::HS256);
        header.typ = None;
        encode(&header, &claims, &self.signer)
            .map(SecretValue::new)
            .map_err(|_| VideoRoomError::TokenSigningFailed)
    }

    fn meeting_token(
        &self,
        name: &str,
        options: &CreateMeetingTokenOptions,
    ) -> Result<SecretValue, VideoRoomError> {
        let now = Utc::now();
        let ttl =
            relative_ttl(options.expires_at, now).unwrap_or(i64::from(self.default_token_ttl));
        let identity = options
            .user_name
            .clone()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let owner = options.is_owner.unwrap_or(false);
        self.token(
            now.timestamp(),
            ttl,
            Some(&identity),
            options.user_name.as_deref(),
            wire!({
                "room": name, "roomJoin": true, "roomAdmin": owner, "canPublish": true,
                "canSubscribe": true, "canPublishData": true, "canUpdateOwnMetadata": owner,
            }),
        )
    }

    async fn call(
        &self,
        service: &str,
        operation: &str,
        data: &impl Serialize,
        grant: Value,
    ) -> Result<Incoming, VideoRoomError> {
        let token = self.token(Utc::now().timestamp(), SERVICE_TOKEN_TTL, None, None, grant)?;
        let mut auth = header::HeaderValue::from_str(&format!("Bearer {}", token.expose()))
            .map_err(|_| HttpError::InvalidConfiguration)?;
        auth.set_sensitive(true);
        let request = self
            .client
            .request(Method::POST, &["twirp", service, operation])?
            .header(header::AUTHORIZATION, auth)
            .header(header::CONTENT_TYPE, "application/json;charset=UTF-8")
            .json(data);
        Ok(send(request).await?)
    }

    fn room(&self, room: RoomWire) -> Room {
        Room {
            name: room.name,
            url: self.join_url.clone(),
            expires_at: None,
            privacy: None,
            max_participants: room.max_participants.filter(|limit| *limit != 0),
            recording: Some(room.active_recording),
        }
    }
}

fn urls(host: &str) -> Result<(Url, String), HttpError> {
    let candidate = if host.contains("://") {
        host.to_owned()
    } else {
        format!("https://{host}")
    };
    let mut http = Url::parse(&candidate).map_err(|_| HttpError::InvalidConfiguration)?;
    let (api_scheme, ws_scheme) = match http.scheme() {
        "ws" | "http" => ("http", "ws"),
        "wss" | "https" => ("https", "wss"),
        _ => return Err(HttpError::InvalidConfiguration),
    };
    http.set_scheme(api_scheme)
        .map_err(|_| HttpError::InvalidConfiguration)?;
    if !secure_endpoint(&http) {
        return Err(HttpError::InvalidConfiguration);
    }
    let mut ws = http.clone();
    ws.set_scheme(ws_scheme)
        .map_err(|_| HttpError::InvalidConfiguration)?;
    Ok((http, ws.as_str().trim_end_matches('/').to_owned()))
}

fn relative_ttl(expires_at: Option<DateTime<Utc>>, now: DateTime<Utc>) -> Option<i64> {
    expires_at.map(|expiry| (expiry - now).num_seconds().max(1))
}

#[derive(Serialize)]
struct Claims<'a> {
    iss: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    sub: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    nbf: i64,
    exp: i64,
    video: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateWire<'a> {
    name: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    empty_timeout: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_participants: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    egress: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomWire {
    name: String,
    #[serde(default, alias = "max_participants")]
    max_participants: Option<u32>,
    #[serde(default, alias = "active_recording")]
    active_recording: bool,
}

#[derive(Deserialize)]
struct RoomList {
    #[serde(default)]
    rooms: Vec<RoomWire>,
}

#[derive(Deserialize)]
struct EgressList {
    #[serde(default)]
    items: Vec<RecordingWire>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ProtoInt {
    Number(i64),
    String(String),
}

impl ProtoInt {
    fn nonzero(self) -> Option<i64> {
        let n = match self {
            Self::Number(value) => value,
            Self::String(value) => value.parse().ok()?,
        };
        (n != 0).then_some(n)
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum EgressStatus {
    Number(u8),
    String(String),
}

impl From<EgressStatus> for RecordingStatus {
    fn from(value: EgressStatus) -> Self {
        match value {
            EgressStatus::Number(3) => Self::Ready,
            EgressStatus::Number(4..=6) => Self::Failed,
            EgressStatus::String(value) if value == "EGRESS_COMPLETE" => Self::Ready,
            EgressStatus::String(value)
                if matches!(
                    value.as_str(),
                    "EGRESS_FAILED" | "EGRESS_ABORTED" | "EGRESS_LIMIT_REACHED"
                ) =>
            {
                Self::Failed
            }
            _ => Self::Processing,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordingWire {
    #[serde(alias = "egress_id")]
    egress_id: String,
    #[serde(alias = "room_name")]
    room_name: String,
    status: Option<EgressStatus>,
    #[serde(alias = "started_at")]
    started_at: Option<ProtoInt>,
    #[serde(default, alias = "file_results")]
    file_results: Vec<FileWire>,
}

#[derive(Deserialize)]
struct FileWire {
    location: Option<String>,
    duration: Option<ProtoInt>,
}

impl From<RecordingWire> for Recording {
    fn from(recording: RecordingWire) -> Self {
        let file = recording.file_results.into_iter().next();
        let (location, duration) = file
            .map(|file| (file.location, file.duration))
            .unwrap_or_default();
        let started_at = recording
            .started_at
            .and_then(ProtoInt::nonzero)
            .and_then(|value| {
                if value.unsigned_abs() >= 1_000_000_000_000_000 {
                    Some(DateTime::from_timestamp_nanos(value))
                } else {
                    DateTime::from_timestamp(value, 0)
                }
            });
        Self {
            id: recording.egress_id,
            room_name: recording.room_name,
            started_at,
            duration: duration
                .and_then(ProtoInt::nonzero)
                .map(|nanos| nanos as f64 / 1e9),
            status: Some(
                recording
                    .status
                    .map(Into::into)
                    .unwrap_or(RecordingStatus::Processing),
            ),
            download_url: location.filter(|value| !value.is_empty()),
        }
    }
}

#[async_trait]
impl VideoRoomsProvider for LiveKit {
    async fn create_room(
        &self,
        options: &CreateRoomOptions,
    ) -> Result<RoomCreated, VideoRoomError> {
        if options.privacy == Some(Privacy::Public) {
            return Err(VideoRoomError::UnsupportedPublicRoom);
        }
        let name = options
            .name
            .clone()
            .unwrap_or_else(|| format!("room-{}", Uuid::new_v4()));
        let recording = options.recording == Some(true);
        let egress = if recording {
            Some(
                self.recording_egress
                    .as_ref()
                    .map(|output| output.resolve(&name))
                    .filter(|value| !value.is_empty())
                    .ok_or(VideoRoomError::MissingRecordingOutput)?,
            )
        } else {
            None
        };
        let request = CreateWire {
            name: &name,
            empty_timeout: relative_ttl(options.expires_at, Utc::now())
                .map(|ttl| u32::try_from(ttl).map_err(|_| HttpError::InvalidRequest))
                .transpose()?,
            max_participants: options.max_participants,
            egress,
        };
        let owner = self.meeting_token(
            &name,
            &CreateMeetingTokenOptions {
                is_owner: Some(true),
                expires_at: options.expires_at,
                ..CreateMeetingTokenOptions::default()
            },
        )?;
        let response = self
            .call(
                ROOM_SERVICE,
                "CreateRoom",
                &request,
                wire!({"roomCreate":true}),
            )
            .await?;
        let mut room = self.room(json(accepted(response)?).await?);
        room.privacy = Some(Privacy::Private);
        room.expires_at = options.expires_at;
        if recording {
            room.recording = Some(true);
        }
        Ok(RoomCreated {
            room,
            token: Some(owner),
        })
    }

    async fn delete_room(&self, name: &str) -> Result<(), VideoRoomError> {
        let response = self
            .call(
                ROOM_SERVICE,
                "DeleteRoom",
                &wire!({"room":name}),
                wire!({"roomCreate":true}),
            )
            .await?;
        if response.status() != StatusCode::NOT_FOUND {
            accepted(response)?;
        }
        Ok(())
    }

    async fn get_room(&self, name: &str) -> Result<Option<Room>, VideoRoomError> {
        let response = self
            .call(
                ROOM_SERVICE,
                "ListRooms",
                &wire!({"names":[name]}),
                wire!({"roomList":true}),
            )
            .await?;
        let rooms: RoomList = json(accepted(response)?).await?;
        Ok(rooms
            .rooms
            .into_iter()
            .find(|room| room.name == name)
            .map(|room| self.room(room)))
    }

    async fn create_meeting_token(
        &self,
        room_name: &str,
        options: &CreateMeetingTokenOptions,
    ) -> Result<SecretValue, VideoRoomError> {
        self.meeting_token(room_name, options)
    }

    async fn list_recordings(&self, room_name: &str) -> Result<Vec<Recording>, VideoRoomError> {
        let response = self
            .call(
                EGRESS_SERVICE,
                "ListEgress",
                &wire!({"roomName":room_name}),
                wire!({"roomRecord":true}),
            )
            .await?;
        let recordings: EgressList = json(accepted(response)?).await?;
        Ok(recordings.items.into_iter().map(Into::into).collect())
    }
}
