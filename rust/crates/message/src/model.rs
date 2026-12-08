use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: Uuid,
    pub participant_a_id: Uuid,
    pub participant_b_id: Uuid,
    pub last_message_at: Option<String>,
    pub unread_count_a: u64,
    pub unread_count_b: u64,
    pub created_at: String,
    pub updated_at: String,
}

impl Thread {
    pub fn includes(&self, user: Uuid) -> bool {
        [self.participant_a_id, self.participant_b_id].contains(&user)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Attachment {
    pub url: String,
    pub mime: String,
}

impl Attachment {
    pub(crate) fn valid(&self) -> bool {
        self.url.encode_utf16().count() <= 2048
            && Url::parse(&self.url).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
            && (1..=255).contains(&self.mime.encode_utf16().count())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub sender_id: Uuid,
    pub body: String,
    pub attachments: Vec<Attachment>,
    pub created_at: String,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadInput {
    pub participant_id: Uuid,
}

#[derive(Deserialize)]
pub(crate) struct SendInput {
    pub body: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
}

#[derive(Deserialize)]
pub(crate) struct EditInput {
    pub body: String,
}

impl SendInput {
    pub(crate) fn valid(&self) -> bool {
        valid_body(&self.body)
            && self.attachments.len() <= 20
            && self.attachments.iter().all(Attachment::valid)
    }
}

pub(crate) fn valid_body(body: &str) -> bool {
    !body.trim().is_empty() && body.encode_utf16().count() <= 10_000
}

pub(crate) fn iso_date(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn thread_room_id(id: Uuid) -> String {
    format!("thread:{id}")
}

pub fn canonical_participants(a: Uuid, b: Uuid) -> Option<(Uuid, Uuid)> {
    (a != b).then(|| (a.min(b), a.max(b)))
}
