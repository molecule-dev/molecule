//! Structured application logging with a swappable provider and level filter.

use std::io::{self, Write};
use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::bond::{Category, Registry};

/// Application logger provider category.
pub const LOGGER: Category<dyn Logger> = Category::new("logger");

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
}

/// A console logger that emits one JSON line per event.
pub struct Console;

impl Logger for Console {
    fn emit(&self, entry: Entry<'_>) {
        if entry.level == Level::Silent {
            return;
        }
        let Ok(line) = serde_json::to_string(&entry) else {
            return;
        };
        if entry.level >= Level::Warn {
            let _ = writeln!(io::stderr().lock(), "{line}");
        } else {
            let _ = writeln!(io::stdout().lock(), "{line}");
        }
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

    /// Read `LOG_LEVEL` when the application builds its logger. Invalid values use `info`.
    pub fn from_env(registry: Arc<Registry>) -> Self {
        Self::new(registry, Level::from_env())
    }

    /// Make the new minimum apply to future events on this handle.
    pub fn set_level(&self, minimum: Level) {
        self.minimum.store(minimum as u8, Ordering::Relaxed);
    }

    /// Return the current minimum.
    pub fn level(&self) -> Level {
        [
            Level::Trace,
            Level::Debug,
            Level::Info,
            Level::Warn,
            Level::Error,
            Level::Silent,
        ][usize::from(self.minimum.load(Ordering::Relaxed))]
    }

    /// Emit one event if it meets the current threshold.
    pub fn emit(&self, entry: Entry<'_>) {
        if entry.level == Level::Silent || entry.level < self.level() {
            return;
        }
        if let Some(provider) = self.registry.get(LOGGER) {
            provider.emit(entry);
        } else {
            Console.emit(entry);
        }
    }
}
