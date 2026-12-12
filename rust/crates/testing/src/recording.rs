use std::sync::Mutex;

use chrono::{DateTime, Utc};
use molecule_api::{
    email::{EmailError, EmailTransport, Message, SendFuture, SendResult},
    logger::{Entry, Level, Logger},
};
use serde_json::{Map, Value};
use uuid::Uuid;

use crate::lock;

#[derive(Default)]
pub struct MockEmail {
    state: Mutex<EmailState>,
    published_ids: bool,
}

#[derive(Default)]
struct EmailState {
    sent: Vec<Message>,
    next_failure: Option<EmailError>,
}

impl MockEmail {
    /// Create a fixture whose delivery IDs use the published npm mock's prefix.
    pub fn published() -> Self {
        Self {
            published_ids: true,
            ..Self::default()
        }
    }

    pub fn sent(&self) -> Vec<Message> {
        lock(&self.state).sent.clone()
    }

    pub fn fail_next(&self, error: EmailError) {
        lock(&self.state).next_failure = Some(error);
    }

    pub fn reset(&self) {
        *lock(&self.state) = EmailState::default();
    }
}

impl EmailTransport for MockEmail {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let mut state = lock(&self.state);
            if let Some(error) = state.next_failure.take() {
                return Err(error);
            }
            let accepted = message
                .to
                .as_slice()
                .iter()
                .map(|value| value.as_str().to_owned())
                .collect();
            state.sent.push(message);
            let prefix = if self.published_ids {
                "mock"
            } else {
                "rust-mock"
            };
            Ok(SendResult {
                accepted,
                rejected: Vec::new(),
                message_id: Some(format!("{prefix}-{}", Uuid::new_v4())),
                response: Some("OK".to_owned()),
            })
        })
    }
}

#[derive(Clone, Debug)]
pub struct RecordedLog {
    pub level: Level,
    pub message: String,
    pub fields: Map<String, Value>,
    pub timestamp: DateTime<Utc>,
}

#[derive(Default)]
pub struct MockLogger(Mutex<Vec<RecordedLog>>);

impl MockLogger {
    pub fn logs(&self) -> Vec<RecordedLog> {
        lock(&self.0).clone()
    }

    pub fn by_level(&self, level: Level) -> Vec<RecordedLog> {
        lock(&self.0)
            .iter()
            .filter(|entry| entry.level == level)
            .cloned()
            .collect()
    }

    pub fn reset(&self) {
        lock(&self.0).clear();
    }
}

impl Logger for MockLogger {
    fn emit(&self, entry: Entry<'_>) {
        lock(&self.0).push(RecordedLog {
            level: entry.level,
            message: entry.message.to_owned(),
            fields: entry.fields.clone(),
            timestamp: Utc::now(),
        });
    }
}
