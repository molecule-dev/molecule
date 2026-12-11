use chrono::{DateTime, SecondsFormat, Utc};
use molecule_api::middleware::validation::trim_coercion_whitespace;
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
            && safe_attachment_url(&self.url)
            && (1..=255).contains(&self.mime.encode_utf16().count())
    }
}

pub(crate) fn safe_attachment_url(value: &str) -> bool {
    Url::parse(value).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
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

pub(crate) fn valid_body(body: &str) -> bool {
    !trim_coercion_whitespace(body).is_empty() && body.encode_utf16().count() <= 10_000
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
