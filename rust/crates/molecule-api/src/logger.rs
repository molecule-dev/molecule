//! Structured application logging with a swappable provider and level filter.

use std::io::{self, Write};
use std::str::FromStr;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, LazyLock};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::bond::{Category, Registry};

/// Application logger provider category.
pub const LOGGER: Category<dyn Logger> = Category::new("logger");
const UNRESOLVED_LEVEL: u8 = u8::MAX;
static CONSOLE_LOGGER: LazyLock<Arc<dyn Logger>> = LazyLock::new(|| Arc::new(Console));

/// Message priority and the threshold that suppresses all output.
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Trace,
    Debug,
    #[default]
    Info,
    Warn,
    Error,
    Silent,
}

impl Level {
    pub(crate) fn from_env() -> Self {
        std::env::var("LOG_LEVEL")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or_default()
    }
}

impl FromStr for Level {
    type Err = UnknownLevel;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.to_ascii_lowercase().as_str() {
            "trace" => Ok(Self::Trace),
            "debug" => Ok(Self::Debug),
            "info" => Ok(Self::Info),
            "warn" => Ok(Self::Warn),
            "error" => Ok(Self::Error),
            "silent" => Ok(Self::Silent),
            _ => Err(UnknownLevel),
        }
    }
}

/// An unrecognized log threshold.
#[derive(Debug)]
pub struct UnknownLevel;

impl std::fmt::Display for UnknownLevel {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("unknown log level")
    }
}

impl std::error::Error for UnknownLevel {}

/// One structured event delivered to a logger provider.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Entry<'a> {
    pub level: Level,
    pub message: &'a str,
    pub fields: &'a Map<String, Value>,
}

/// Thread-safe destination for application logs.
pub trait Logger: Send + Sync {
    fn emit(&self, entry: Entry<'_>);

    /// Report a destination failure when the caller has a fallback.
    fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        self.emit(entry);
        Ok(())
    }
}

/// A logging destination could not accept the event.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LogUnavailable;

impl std::fmt::Display for LogUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("log destination unavailable")
    }
}

impl std::error::Error for LogUnavailable {}

/// A console logger that emits one JSON line per event.
pub struct Console;

impl Logger for Console {
    fn emit(&self, entry: Entry<'_>) {
        let _ = self.try_emit(entry);
    }

    fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        if entry.level == Level::Silent {
            return Ok(());
        }
        let line = serde_json::to_string(&entry).map_err(|_| LogUnavailable)?;
        if entry.level >= Level::Warn {
            writeln!(io::stderr().lock(), "{line}")
        } else {
            writeln!(io::stdout().lock(), "{line}")
        }
        .map_err(|_| LogUnavailable)
    }
}

/// Application logging handle. Each event resolves the current provider.
pub struct Log {
    registry: Arc<Registry>,
    minimum: AtomicU8,
}

impl Log {
    /// Create a logger with the selected threshold and a console fallback.
    pub fn new(registry: Arc<Registry>, minimum: Level) -> Self {
        Self {
            registry,
            minimum: AtomicU8::new(minimum as u8),
        }
    }

    /// Read `LOG_LEVEL` on the first use. Invalid values use `info`.
    pub fn from_env(registry: Arc<Registry>) -> Self {
        Self {
            registry,
            minimum: AtomicU8::new(UNRESOLVED_LEVEL),
        }
    }

    /// Make the new minimum apply to future events on this handle.
    pub fn set_level(&self, minimum: Level) {
        self.minimum.store(minimum as u8, Ordering::Relaxed);
    }

    /// Return the current minimum.
    pub fn level(&self) -> Level {
        self.resolve_level(Level::from_env)
    }

    fn resolve_level(&self, environment: impl FnOnce() -> Level) -> Level {
        let mut level = self.minimum.load(Ordering::Relaxed);
        if level == UNRESOLVED_LEVEL {
            let configured = environment() as u8;
            level = match self.minimum.compare_exchange(
                UNRESOLVED_LEVEL,
                configured,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => configured,
                Err(current) => current,
            };
        }
        [
            Level::Trace,
            Level::Debug,
            Level::Info,
            Level::Warn,
            Level::Error,
            Level::Silent,
        ][usize::from(level)]
    }

    /// Use a provider from this application for subsequent events.
    pub fn set_logger(&self, logger: Arc<dyn Logger>) {
        self.registry.bond(LOGGER, logger);
    }

    /// Restore the console logger for this application.
    pub fn reset_logger(&self) {
        self.set_logger(CONSOLE_LOGGER.clone());
    }

    /// Check whether the application has an active custom logger.
    pub fn has_logger(&self) -> bool {
        self.registry
            .get(LOGGER)
            .is_some_and(|logger| !Arc::ptr_eq(&logger, &CONSOLE_LOGGER))
    }

    /// Emit one event if it meets the current threshold.
    pub fn emit(&self, entry: Entry<'_>) {
        let _ = self.try_emit(entry);
    }

    /// Emit one eligible event and report a destination failure to the caller.
    pub fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        if entry.level == Level::Silent || entry.level < self.level() {
            return Ok(());
        }
        if let Some(provider) = self.registry.get(LOGGER) {
            provider.try_emit(entry)
        } else {
            Console.try_emit(entry)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct Capture(Mutex<Vec<(Level, String)>>);

    impl Logger for Capture {
        fn emit(&self, entry: Entry<'_>) {
            self.0
                .lock()
                .unwrap()
                .push((entry.level, entry.message.to_owned()));
        }
    }

    #[test]
    fn logger_resolves_late_levels_and_honors_a_concurrent_override() {
        let setting = Log::from_env(Arc::new(Registry::default()));
        assert_eq!(setting.resolve_level(|| Level::Warn), Level::Warn);
        assert_eq!(
            setting.resolve_level(|| panic!("configured level should have been cached")),
            Level::Warn
        );
        let setting = Log::from_env(Arc::new(Registry::default()));
        assert_eq!(
            setting.resolve_level(|| {
                setting.set_level(Level::Error);
                Level::Debug
            }),
            Level::Error
        );
        assert_eq!(setting.level(), Level::Error);
    }

    #[test]
    fn logger_dispatches_filtered_events_to_the_current_registry_provider() {
        let registry = Arc::new(Registry::default());
        let log = Log::new(registry.clone(), Level::Info);
        let receiver = Arc::new(Capture::default());
        let replacement = Arc::new(Capture::default());
        assert!(!log.has_logger());
        log.set_logger(receiver.clone());
        assert!(log.has_logger());
        let fields = Map::new();
        let event = |level, message| Entry {
            level,
            message,
            fields: &fields,
        };
        log.emit(event(Level::Debug, "ignored"));
        log.emit(event(Level::Info, "rust-configured"));
        registry.bond(LOGGER, replacement.clone());
        log.emit(event(Level::Warn, "rust-replacement"));
        log.set_level(Level::Silent);
        log.emit(event(Level::Error, "suppressed"));
        assert_eq!(
            *receiver.0.lock().unwrap(),
            [(Level::Info, "rust-configured".into())]
        );
        assert_eq!(
            *replacement.0.lock().unwrap(),
            [(Level::Warn, "rust-replacement".into())]
        );
        log.reset_logger();
        assert!(registry.get(LOGGER).is_some());
        assert!(!log.has_logger());
        assert_eq!(log.level(), Level::Silent);
    }
}
