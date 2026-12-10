use std::{
    io::{self, Write},
    sync::{Arc, Weak},
};

use molecule_api::{
    activity::{ActivityEvent, ActivityFuture, ActivitySink, ActivityStatus, ActivityType},
    bond::Registry,
    logger::{Entry, Level, Log},
};
use serde_json::{Map, Value};

/// Record an activity outcome via the bonded logger. Raw payloads, recipients,
/// and summaries can carry credentials or personal information.
pub struct ConsoleActivity {
    logger: ActivityLogger,
}

enum ActivityLogger {
    Fixed(Arc<Log>),
    Application(Weak<Registry>),
}

impl ConsoleActivity {
    /// Use an explicitly supplied logging handle.
    pub fn new(log: Arc<Log>) -> Self {
        Self {
            logger: ActivityLogger::Fixed(log),
        }
    }

    /// Create a sink that can be bonded to the application that owns its logger.
    pub fn for_application(registry: &Arc<Registry>) -> Self {
        Self {
            logger: ActivityLogger::Application(Arc::downgrade(registry)),
        }
    }
}

impl ActivitySink for ConsoleActivity {
    fn record(&self, event: ActivityEvent) -> ActivityFuture<'_> {
        Box::pin(async move {
            let category = activity_type(event.category);
            let status = activity_status(event.status);
            let fields = Map::from_iter([
                ("id".to_owned(), Value::from(event.id)),
                ("type".to_owned(), Value::from(category)),
                ("status".to_owned(), Value::from(status)),
                ("timestamp".to_owned(), Value::from(event.timestamp)),
            ]);
            let message = format!("[activity] {category} {status}");
            let entry = Entry {
                level: Level::Info,
                message: &message,
                fields: &fields,
            };
            let result = match &self.logger {
                ActivityLogger::Fixed(log) => log.try_emit(entry),
                ActivityLogger::Application(registry) => registry
                    .upgrade()
                    .map_or(Ok(()), |registry| Log::from_env(registry).try_emit(entry)),
            };
            // The fallback is independent of the failed provider and omits all event fields.
            if result.is_err() && writeln!(io::stderr().lock(), "Activity logger failed.").is_ok() {
                let _ = writeln!(io::stdout().lock(), "{message}");
            }
            Ok(())
        })
    }
}

fn activity_type(category: ActivityType) -> &'static str {
    match category {
        ActivityType::Email => "email",
        ActivityType::Sms => "sms",
        ActivityType::Push => "push",
        ActivityType::Webhook => "webhook",
        ActivityType::Channel => "channel",
    }
}

fn activity_status(status: ActivityStatus) -> &'static str {
    match status {
        ActivityStatus::Captured => "captured",
        ActivityStatus::Sent => "sent",
        ActivityStatus::Delivered => "delivered",
        ActivityStatus::Failed => "failed",
    }
}
