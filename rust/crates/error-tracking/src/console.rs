use std::sync::{Arc, PoisonError, RwLock};

use molecule_api::error_tracking::{
    Context, ErrorTrackingProvider, Severity, TrackingError, User, sanitized_data,
};
use molecule_api::logger::{Console, Entry, Level, Logger};
use serde_json::Value;
use uuid::Uuid;

pub struct ConsoleTracker {
    logger: Arc<dyn Logger>,
    user: RwLock<Option<User>>,
}

impl Default for ConsoleTracker {
    fn default() -> Self {
        Self::new(Arc::new(Console))
    }
}

impl ConsoleTracker {
    pub fn new(logger: Arc<dyn Logger>) -> Self {
        Self {
            logger,
            user: RwLock::new(None),
        }
    }

    fn capture(
        &self,
        message: &str,
        level: Level,
        fields: &[(&str, Value)],
        context: Option<&Context>,
    ) -> String {
        let id = Uuid::new_v4().to_string();
        let mut context = context.map_or_else(Context::default, Context::sanitized);
        if context.user.is_none() {
            context.user = self
                .user
                .read()
                .unwrap_or_else(PoisonError::into_inner)
                .clone();
        }
        let mut event = serde_json::to_value(context)
            .ok()
            .and_then(|value| match value {
                Value::Object(fields) => Some(fields),
                _ => None,
            })
            .unwrap_or_default();
        event.insert("eventId".to_owned(), Value::String(id.clone()));
        event.extend(
            fields
                .iter()
                .map(|(name, value)| (name.to_string(), value.clone())),
        );
        self.logger.emit(Entry {
            level,
            message,
            fields: &event,
        });
        id
    }
}

impl ErrorTrackingProvider for ConsoleTracker {
    fn capture_exception(
        &self,
        error: &Value,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        Ok(Some(self.capture(
            "error-tracking: exception captured",
            Level::Error,
            &[("error", sanitized_data(error))],
            context,
        )))
    }

    fn capture_message(
        &self,
        message: &str,
        level: Severity,
        context: Option<&Context>,
    ) -> Result<Option<String>, TrackingError> {
        let fields = [
            ("message", Value::String(message.to_owned())),
            ("level", serde_json::to_value(level).unwrap_or(Value::Null)),
        ];
        Ok(Some(self.capture(
            "error-tracking: message captured",
            level.into(),
            &fields,
            context,
        )))
    }

    fn set_user(&self, user: Option<User>) -> Result<(), TrackingError> {
        *self.user.write().unwrap_or_else(PoisonError::into_inner) = user;
        Ok(())
    }
}
