use std::collections::BTreeMap;

use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::video_meetings::{Meeting, MeetingFields, MeetingType, Recording, Settings};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize)]
pub(crate) struct WirePayload<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    topic: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agenda: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    password: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_time: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timezone: Option<&'a str>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    kind: Option<u32>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    settings: BTreeMap<String, Value>,
}

impl<'a> WirePayload<'a> {
    pub(crate) fn new(
        topic: Option<&'a str>,
        fields: &'a MeetingFields,
        kind: Option<u32>,
    ) -> Self {
        Self {
            topic,
            agenda: fields.agenda.as_deref(),
            password: fields.password.as_deref(),
            duration: fields.duration_minutes,
            start_time: fields
                .start_time
                .map(|time| time.to_rfc3339_opts(SecondsFormat::Millis, true)),
            timezone: fields.timezone.as_deref(),
            kind,
            settings: fields
                .settings
                .as_ref()
                .map(settings_payload)
                .unwrap_or_default(),
        }
    }
}

fn settings_payload(settings: &Settings) -> BTreeMap<String, Value> {
    let toggles = [
        ("host_video", settings.host_video),
        ("participant_video", settings.participant_video),
        ("join_before_host", settings.join_before_host),
        ("mute_upon_entry", settings.mute_upon_entry),
        ("waiting_room", settings.waiting_room),
    ];
    let mut values: BTreeMap<_, _> = toggles
        .into_iter()
        .filter_map(|(key, flag)| flag.map(|flag| (key.to_owned(), Value::Bool(flag))))
        .collect();
    if let Some(recording) = settings.auto_recording {
        let recording = match recording {
            Recording::None => "none",
            Recording::Local => "local",
            Recording::Cloud => "cloud",
        };
        values.insert("auto_recording".into(), recording.into());
    }
    values.extend(settings.extra.clone());
    values
}

#[derive(Deserialize)]
pub(crate) struct MeetingResponse {
    id: Option<MeetingId>,
    topic: Option<String>,
    agenda: Option<String>,
    #[serde(rename = "type")]
    kind: Option<u32>,
    start_time: Option<DateTime<Utc>>,
    duration: Option<u32>,
    timezone: Option<String>,
    password: Option<String>,
    join_url: Option<String>,
    start_url: Option<String>,
    settings: Option<WireSettings>,
}

impl MeetingResponse {
    pub(crate) fn normalize(self) -> Meeting {
        let meeting_code = self.id.map(|id| match id {
            MeetingId::Number(number) => number.to_string(),
            MeetingId::Text(text) => text,
        });
        Meeting {
            id: meeting_code.clone().unwrap_or_default(),
            topic: self.topic.unwrap_or_default(),
            join_url: self.join_url.unwrap_or_default(),
            start_url: self.start_url,
            meeting_code,
            kind: match self.kind {
                Some(1) => Some(MeetingType::Instant),
                Some(2) => Some(MeetingType::Scheduled),
                Some(3 | 8) => Some(MeetingType::Recurring),
                _ => None,
            },
            fields: MeetingFields {
                start_time: self.start_time,
                duration_minutes: self.duration,
                agenda: self.agenda,
                password: self.password,
                settings: self.settings.and_then(WireSettings::normalize),
                timezone: self.timezone,
            },
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum MeetingId {
    Number(u64),
    Text(String),
}

#[derive(Deserialize)]
struct WireSettings {
    host_video: Option<bool>,
    participant_video: Option<bool>,
    join_before_host: Option<bool>,
    mute_upon_entry: Option<bool>,
    waiting_room: Option<bool>,
    auto_recording: Option<Recording>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

impl WireSettings {
    fn normalize(self) -> Option<Settings> {
        let settings = Settings {
            host_video: self.host_video,
            participant_video: self.participant_video,
            join_before_host: self.join_before_host,
            mute_upon_entry: self.mute_upon_entry,
            waiting_room: self.waiting_room,
            auto_recording: self.auto_recording,
            extra: self.extra,
        };
        (settings != Settings::default()).then_some(settings)
    }
}
