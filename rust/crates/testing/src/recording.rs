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
pub struct MockEmail(Mutex<EmailState>);

#[derive(Default)]
struct EmailState {
    sent: Vec<Message>,
    next_failure: Option<EmailError>,
}

impl MockEmail {
    pub fn sent(&self) -> Vec<Message> {
        lock(&self.0).sent.clone()
    }

    pub fn fail_next(&self, error: EmailError) {
        lock(&self.0).next_failure = Some(error);
    }

    pub fn reset(&self) {
        *lock(&self.0) = EmailState::default();
    }
}

impl EmailTransport for MockEmail {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let mut state = lock(&self.0);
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
            Ok(SendResult {
                accepted,
                rejected: Vec::new(),
                message_id: Some(format!("rust-mock-{}", Uuid::new_v4())),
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
