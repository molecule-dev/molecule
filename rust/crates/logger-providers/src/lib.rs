//! Structured console, Pino-style, and Winston-style logging destinations.

mod activity;
mod winston_file;
mod winston_http;

use std::{
    backtrace::Backtrace,
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{self, Write},
    path::Path,
    sync::{
        Arc, LazyLock, Mutex, OnceLock,
        atomic::{AtomicU8, Ordering},
    },
};

use chrono::{Local, SecondsFormat, Utc};
use molecule_api::{
    config::ConfigProvider,
    logger::{Entry, Level, LogUnavailable, Logger},
};
use serde_json::{Map, Value, json};

pub use activity::ConsoleActivity;
pub use winston_file::WinstonFile;
pub use winston_http::{WinstonHttp, WinstonHttpBatch, WinstonHttpOptions};

static PINO_HOST: LazyLock<Option<String>> = LazyLock::new(|| {
    hostname::get()
        .ok()
        .map(|name| name.to_string_lossy().into_owned())
});

/// Complete lines are delivered as one operation so concurrent writers cannot interleave records.
pub trait Destination: Send + Sync {
    fn write_line(&self, level: Level, record: &str) -> io::Result<()>;
}

pub struct Terminal;

impl Destination for Terminal {
    fn write_line(&self, level: Level, record: &str) -> io::Result<()> {
        if level >= Level::Warn {
            writeln!(io::stderr().lock(), "{record}")
        } else {
            writeln!(io::stdout().lock(), "{record}")
        }
    }
}

struct Stdout;

impl Destination for Stdout {
    fn write_line(&self, _level: Level, record: &str) -> io::Result<()> {
        writeln!(io::stdout().lock(), "{record}")
    }
}

/// Console logging with core-level filtering and a backtrace for trace records.
pub struct Console {
    destination: Arc<dyn Destination>,
}

impl Console {
    pub fn new(destination: Arc<dyn Destination>) -> Self {
        Self { destination }
    }
}

impl Default for Console {
    fn default() -> Self {
        Self::new(Arc::new(ConsoleTerminal))
    }
}

impl Logger for Console {
    fn emit(&self, entry: Entry<'_>) {
        let _ = self.try_emit(entry);
    }

    fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        if entry.level == Level::Silent {
            return Ok(());
        }
        let mut fields = entry.fields.clone();
        redact_fields(&mut fields);
        self.destination
            .write_line(entry.level, &console_line(entry, fields, true))
            .map_err(|_| LogUnavailable)
    }
}

struct ConsoleTerminal;

impl Destination for ConsoleTerminal {
    fn write_line(&self, level: Level, record: &str) -> io::Result<()> {
        if level == Level::Trace {
            writeln!(io::stderr().lock(), "{record}")
        } else {
            Terminal.write_line(level, record)
        }
    }
}

/// Writer-backed destination shared by a logger and its children.
pub struct Stream<W>(Mutex<W>);

impl<W: Write + Send> Stream<W> {
    pub fn new(writer: W) -> Self {
        Self(Mutex::new(writer))
    }
}

impl<W: Write + Send> Destination for Stream<W> {
    fn write_line(&self, _level: Level, record: &str) -> io::Result<()> {
        let mut writer = self
            .0
            .lock()
            .map_err(|_| io::Error::other("log destination unavailable"))?;
        writeln!(writer, "{record}")?;
        writer.flush()
    }
}

impl Stream<File> {
    /// Open an append-only file and default to private permissions for a newly created file.
    pub fn append(path: impl AsRef<Path>) -> io::Result<Self> {
        append_log(path.as_ref()).map(Self::new)
    }
}

fn append_log(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options.open(path)
}

#[derive(Clone)]
pub struct Transport {
    pub destination: Arc<dyn Destination>,
    pub minimum: Option<Level>,
}

impl Default for Transport {
    fn default() -> Self {
        Self {
            destination: Arc::new(Terminal),
            minimum: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Format {
    #[default]
    Console,
    Loglevel,
    PinoJson,
    PinoPretty,
    WinstonJson,
    WinstonConsole,
}

pub struct Options {
    pub name: Option<String>,
    pub minimum: Level,
    pub format: Format,
    pub transports: Vec<Transport>,
}

/// Pino output options with pass-through filtering unless a minimum is specified.
#[derive(Default)]
pub struct PinoOptions {
    pub name: Option<String>,
    pub minimum: Option<Level>,
    pub pretty: bool,
    /// An unset threshold in a multi-target configuration defaults to `Info`.
    pub transports: Vec<Transport>,
    pub destination: Option<Arc<dyn Destination>>,
}

/// Winston formatting and per-instance or per-transport filtering.
#[derive(Default)]
pub struct WinstonOptions {
    pub minimum: Option<Level>,
    pub pretty: bool,
    /// Missing transports use standard output. An explicit empty list disables output.
    pub transports: Option<Vec<Transport>>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            name: None,
            minimum: Level::Trace,
            format: Format::Console,
            transports: vec![Transport::default()],
        }
    }
}

#[derive(Clone)]
pub struct StructuredLogger {
    configuration: Arc<Configuration>,
    level_override: Option<Arc<AtomicU8>>,
    context: Map<String, Value>,
}

const LEVEL_INHERITED: u8 = u8::MAX;

/// An application-scoped Pino provider and its shared child logger configuration.
pub struct Pino {
    config: Arc<dyn ConfigProvider>,
    destination: Option<Arc<dyn Destination>>,
    provider: OnceLock<StructuredLogger>,
}

impl Pino {
    pub fn new(config: Arc<dyn ConfigProvider>) -> Self {
        Self {
            config,
            destination: None,
            provider: OnceLock::new(),
        }
    }

    pub fn with_destination(
        config: Arc<dyn ConfigProvider>,
        destination: Arc<dyn Destination>,
    ) -> Self {
        Self {
            config,
            destination: Some(destination),
            provider: OnceLock::new(),
        }
    }

    pub fn child(&self, bindings: Map<String, Value>) -> StructuredLogger {
        self.provider().child(bindings)
    }

    fn provider(&self) -> &StructuredLogger {
        self.provider.get_or_init(|| {
            let mode = self.config.get("NODE_ENV");
            let pretty = !mode.is_some_and(|value| value.expose() == "production");
            match &self.destination {
                Some(destination) => StructuredLogger::pino(None, pretty, destination.clone()),
                None => StructuredLogger::with_pino_options(PinoOptions {
                    pretty,
                    ..PinoOptions::default()
                }),
            }
        })
    }
}

/// Default Winston provider using colorized console output and pass-through `Trace` level.
pub struct Winston(StructuredLogger);

impl Winston {
    pub fn new(destination: Arc<dyn Destination>) -> Self {
        Self(StructuredLogger::with_winston_options(WinstonOptions {
            pretty: true,
            transports: Some(vec![Transport {
                destination,
                minimum: None,
            }]),
            ..WinstonOptions::default()
        }))
    }

    pub fn set_level(&self, minimum: Level) {
        self.0.set_level(minimum);
    }

    pub fn level(&self) -> Level {
        self.0.level()
    }
}

impl Default for Winston {
    fn default() -> Self {
        Self(StructuredLogger::with_winston_options(WinstonOptions {
            pretty: true,
            ..WinstonOptions::default()
        }))
    }
}

impl Logger for Winston {
    fn emit(&self, entry: Entry<'_>) {
        self.0.emit(entry);
    }

    fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        self.0.try_emit(entry)
    }
}

impl Logger for Pino {
    fn emit(&self, entry: Entry<'_>) {
        self.provider().emit(entry);
    }

    fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        self.provider().try_emit(entry)
    }
}

/// The default and named loglevel providers for one application.
pub struct Loglevel {
    default: StructuredLogger,
    named: Mutex<HashMap<String, StructuredLogger>>,
    destination: Arc<dyn Destination>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct InvalidLoggerName;

impl std::fmt::Display for InvalidLoggerName {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("You must supply a name when creating a logger.")
    }
}

impl std::error::Error for InvalidLoggerName {}

impl Loglevel {
    pub fn new(destination: Arc<dyn Destination>) -> Self {
        Self {
            default: StructuredLogger::loglevel(destination.clone()),
            named: Mutex::new(HashMap::new()),
            destination,
        }
    }

    pub fn provider(&self) -> &StructuredLogger {
        &self.default
    }

    /// Set the threshold shared by the default logger and its named handles.
    pub fn set_level(&self, minimum: Level) {
        self.default.set_level(minimum);
    }

    /// Read the current threshold of the default logger.
    pub fn level(&self) -> Level {
        self.default.level()
    }

    /// Reuse a named provider and update the threshold seen by all its handles.
    pub fn create_logger(
        &self,
        name: Option<&str>,
        level: Option<Level>,
    ) -> Result<StructuredLogger, InvalidLoggerName> {
        let minimum = level.unwrap_or(Level::Trace);
        let name = name.unwrap_or("molecule");
        if name.is_empty() {
            return Err(InvalidLoggerName);
        }
        if name == "molecule" {
            self.default.set_level(minimum);
            return Ok(self.default.clone());
        }
        let mut named = self.named.lock().unwrap_or_else(|error| error.into_inner());
        let provider = named.entry(name.to_owned()).or_insert_with(|| {
            StructuredLogger::new(Options {
                name: Some(name.into()),
                format: Format::Loglevel,
                transports: vec![Transport {
                    destination: self.destination.clone(),
                    minimum: None,
                }],
                minimum,
            })
        });
        provider.set_level(minimum);
        Ok(provider.clone())
    }
}

impl Default for Loglevel {
    fn default() -> Self {
        Self::new(Arc::new(ConsoleTerminal))
    }
}

struct Configuration {
    name: Option<String>,
    minimum: AtomicU8,
    format: Format,
    transports: Vec<Transport>,
}

impl StructuredLogger {
    pub fn new(options: Options) -> Self {
        Self {
            configuration: Arc::new(Configuration {
                name: options.name,
                minimum: AtomicU8::new(options.minimum as u8),
                format: options.format,
                transports: options.transports,
            }),
            level_override: None,
            context: Map::new(),
        }
    }

    pub fn pino(name: Option<String>, pretty: bool, destination: Arc<dyn Destination>) -> Self {
        let format = if pretty {
            Format::PinoPretty
        } else {
            Format::PinoJson
        };
        Self::new(Options {
            name,
            format,
            transports: vec![Transport {
                destination,
                minimum: None,
            }],
            ..Options::default()
        })
    }

    /// Use a destination first, then pretty output, then configured transports.
    pub fn with_pino_options(mut options: PinoOptions) -> Self {
        let output = |destination| Transport {
            destination,
            minimum: None,
        };
        let (format, transports) = if let Some(destination) = options.destination {
            (Format::PinoJson, vec![output(destination)])
        } else if options.pretty {
            (Format::PinoPretty, vec![output(Arc::new(Stdout))])
        } else if options.transports.is_empty() {
            (Format::PinoJson, vec![output(Arc::new(Stdout))])
        } else {
            if options.transports.len() > 1 {
                for transport in &mut options.transports {
                    transport.minimum.get_or_insert(Level::Info);
                }
            }
            (Format::PinoJson, options.transports)
        };
        Self::new(Options {
            name: options.name,
            minimum: options.minimum.unwrap_or(Level::Trace),
            format,
            transports,
        })
    }

    pub fn winston(pretty: bool, transports: Vec<Transport>) -> Self {
        Self::with_winston_options(WinstonOptions {
            pretty,
            transports: Some(transports),
            ..WinstonOptions::default()
        })
    }

    /// Build a Winston logger with pass-through filtering and a console destination by default.
    pub fn with_winston_options(options: WinstonOptions) -> Self {
        let format = if options.pretty {
            Format::WinstonConsole
        } else {
            Format::WinstonJson
        };
        Self::new(Options {
            format,
            minimum: options.minimum.unwrap_or(Level::Trace),
            transports: options.transports.unwrap_or_else(|| {
                vec![Transport {
                    destination: Arc::new(Stdout),
                    minimum: None,
                }]
            }),
            ..Options::default()
        })
    }

    pub fn loglevel(destination: Arc<dyn Destination>) -> Self {
        Self::new(Options {
            name: Some("molecule".into()),
            format: Format::Loglevel,
            transports: vec![Transport {
                destination,
                minimum: None,
            }],
            ..Options::default()
        })
    }

    pub fn child(&self, bindings: Map<String, Value>) -> Self {
        let mut context = self.context.clone();
        context.extend(bindings);
        let inherited = self
            .level_override
            .as_ref()
            .map_or(LEVEL_INHERITED, |slot| slot.load(Ordering::Relaxed));
        Self {
            configuration: self.configuration.clone(),
            level_override: Some(Arc::new(AtomicU8::new(inherited))),
            context,
        }
    }

    pub fn set_level(&self, minimum: Level) {
        if let Some(override_slot) = &self.level_override {
            override_slot.store(minimum as u8, Ordering::Relaxed);
        } else {
            self.configuration
                .minimum
                .store(minimum as u8, Ordering::Relaxed);
        }
    }

    pub fn level(&self) -> Level {
        const LEVELS: [Level; 6] = [
            Level::Trace,
            Level::Debug,
            Level::Info,
            Level::Warn,
            Level::Error,
            Level::Silent,
        ];
        let raw = self
            .level_override
            .as_ref()
            .map(|slot| slot.load(Ordering::Relaxed))
            .filter(|value| *value != LEVEL_INHERITED)
            .unwrap_or_else(|| self.configuration.minimum.load(Ordering::Relaxed));
        LEVELS[usize::from(raw)]
    }
}

impl Logger for StructuredLogger {
    fn emit(&self, entry: Entry<'_>) {
        let _ = self.try_emit(entry);
    }

    fn try_emit(&self, entry: Entry<'_>) -> Result<(), LogUnavailable> {
        if entry.level == Level::Silent {
            return Ok(());
        }
        let minimum = self.level();
        if minimum == Level::Silent
            || (entry.level < minimum
                && matches!(
                    self.configuration.format,
                    Format::PinoJson | Format::PinoPretty
                ))
        {
            return Ok(());
        }
        let transports = self
            .configuration
            .transports
            .iter()
            .filter(|transport| entry.level >= transport.minimum.unwrap_or(minimum));
        let mut destinations = transports.peekable();
        if destinations.peek().is_none() {
            return Ok(());
        }
        let mut fields = self.context.clone();
        fields.extend(entry.fields.clone());
        redact_fields(&mut fields);
        let record = format_line(
            self.configuration.format,
            self.configuration.name.as_deref(),
            entry,
            fields,
        );
        let mut result = Ok(());
        for transport in destinations {
            if transport
                .destination
                .write_line(entry.level, &record)
                .is_err()
            {
                result = Err(LogUnavailable);
            }
        }
        result
    }
}

fn format_line(
    format: Format,
    name: Option<&str>,
    entry: Entry<'_>,
    mut fields: Map<String, Value>,
) -> String {
    let now = Utc::now();
    match format {
        Format::PinoJson => {
            fields.insert("level".into(), Value::from(pino_level(entry.level)));
            fields.insert("time".into(), Value::from(now.timestamp_millis()));
            fields
                .entry("pid".to_owned())
                .or_insert_with(|| Value::from(std::process::id()));
            fields.insert("msg".into(), Value::from(entry.message));
            if let Some(host) = PINO_HOST.as_deref() {
                fields
                    .entry("hostname".to_owned())
                    .or_insert_with(|| Value::from(host));
            }
            if let Some(name) = name {
                fields
                    .entry("name".to_owned())
                    .or_insert_with(|| Value::from(name));
            }
            Value::Object(fields).to_string()
        }
        Format::WinstonJson => {
            fields.insert("level".into(), Value::from(winston_level(entry.level)));
            fields.insert(
                "timestamp".into(),
                Value::from(now.to_rfc3339_opts(SecondsFormat::Millis, true)),
            );
            fields.insert("message".into(), Value::from(entry.message));
            Value::Object(fields).to_string()
        }
        Format::PinoPretty => pino_pretty(now, name, entry, fields),
        Format::WinstonConsole => {
            let level = winston_level(entry.level);
            let color = match entry.level {
                Level::Trace => 35,
                Level::Debug => 34,
                Level::Info => 32,
                Level::Warn => 33,
                Level::Error => 31,
                Level::Silent => 39,
            };
            fields.remove("level");
            fields.remove("message");
            fields.remove("timestamp");
            let stack = match fields.remove("stack") {
                Some(Value::String(stack)) => Some(stack),
                Some(other) => {
                    fields.insert("stack".into(), other);
                    None
                }
                None => None,
            };
            let mut line = format!(
                "{} \x1b[{color}m{level}\x1b[39m: {}",
                now.with_timezone(&Local).format("%H:%M:%S"),
                one_line(entry.message)
            );
            if !fields.is_empty() {
                line.push(' ');
                line.push_str(&Value::Object(fields).to_string());
            }
            if let Some(stack) = stack {
                line.push('\n');
                line.push_str(&stack);
            }
            line
        }
        Format::Console => console_line(entry, fields, false),
        Format::Loglevel => console_line(entry, fields, true),
    }
}

fn pino_pretty(
    timestamp: chrono::DateTime<Utc>,
    configured_name: Option<&str>,
    entry: Entry<'_>,
    mut fields: Map<String, Value>,
) -> String {
    use std::fmt::Write as _;

    let color = match entry.level {
        Level::Trace => 90,
        Level::Debug => 34,
        Level::Info => 32,
        Level::Warn => 33,
        Level::Error => 31,
        Level::Silent => 39,
    };
    let field_name = if fields.get("name").is_some_and(Value::is_string) {
        fields.remove("name").and_then(|value| match value {
            Value::String(name) => Some(name),
            _ => None,
        })
    } else {
        None
    };
    let name = field_name.as_deref().or(configured_name);
    let level = level_name(entry.level).to_ascii_uppercase();
    let mut output = format!(
        "[{}] \x1b[{color}m{level}\x1b[39m",
        timestamp.format("%H:%M:%S")
    );
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        let _ = write!(output, " ({})", one_line(name));
    }
    let _ = write!(output, ": \x1b[36m{}\x1b[39m", one_line(entry.message));
    let errors = ["err", "error"].map(|key| (key, fields.remove(key)));
    for (key, value) in fields {
        if matches!(key.as_str(), "time" | "level" | "pid" | "hostname" | "msg") {
            continue;
        }
        let _ = write!(output, "\n    \x1b[35m{}\x1b[39m: ", one_line(&key));
        if let Ok(json) = serde_json::to_string_pretty(&value) {
            output.push_str(&json.replace('\n', "\n    "));
        }
    }
    for (key, value) in errors {
        if let Some(value) = value {
            pino_pretty_error(&mut output, key, value);
        }
    }
    output
}

fn pino_pretty_error(output: &mut String, key: &str, error: Value) {
    use std::fmt::Write as _;

    let Value::Object(mut fields) = error else {
        let _ = write!(output, "\n    \x1b[35m{key}\x1b[39m: {error}");
        return;
    };
    if fields.is_empty() {
        let _ = write!(output, "\n    {key}: {{}}");
        return;
    }
    let _ = write!(output, "\n    {key}: {{");
    let ordered = ["type", "message", "stack"]
        .into_iter()
        .filter_map(|key| fields.remove(key).map(|value| (key.to_owned(), value)))
        .collect::<Vec<_>>();
    let mut entries = ordered.into_iter().chain(fields).peekable();
    while let Some((property, value)) = entries.next() {
        let comma = if entries.peek().is_some() { "," } else { "" };
        if property == "stack"
            && let Some(stack) = value.as_str()
        {
            output.push_str("\n      \"stack\":");
            for line in stack.split('\n') {
                let _ = write!(
                    output,
                    "\n          {}",
                    one_line(line.trim_end_matches('\r'))
                );
            }
            output.push_str(comma);
        } else if let Ok(json) = serde_json::to_string_pretty(&value) {
            let name = Value::String(property);
            let _ = write!(
                output,
                "\n      {name}: {}{comma}",
                json.replace('\n', "\n      ")
            );
        }
    }
    output.push_str("\n    }");
}

fn console_line(entry: Entry<'_>, fields: Map<String, Value>, trace_stack: bool) -> String {
    let mut record = json!({"level": entry.level, "message": entry.message, "fields": fields});
    if trace_stack && entry.level == Level::Trace {
        record["stack"] = Value::String(Backtrace::force_capture().to_string());
    }
    record.to_string()
}

fn one_line(input: &str) -> String {
    let mut line = String::with_capacity(input.len());
    for character in input.chars() {
        if character.is_control() {
            line.extend(character.escape_default());
        } else {
            line.push(character);
        }
    }
    line
}

fn redact_fields(fields: &mut Map<String, Value>) {
    for (key, value) in fields {
        let canonical = key
            .bytes()
            .filter(|byte| byte.is_ascii_alphanumeric())
            .map(|byte| byte.to_ascii_lowercase())
            .collect::<Vec<_>>();
        let key = std::str::from_utf8(&canonical).expect("normalization retained ASCII");
        if matches!(
            key,
            "authorization"
                | "cookie"
                | "setcookie"
                | "password"
                | "passphrase"
                | "secret"
                | "apikey"
                | "clientsecret"
                | "privatekey"
                | "token"
                | "accesstoken"
                | "refreshtoken"
                | "idtoken"
                | "otp"
                | "totp"
                | "logincode"
        ) || ["apikey", "secret", "privatekey", "password", "token"]
            .iter()
            .any(|part| key.ends_with(part))
        {
            *value = Value::String("[redacted]".into());
        } else {
            redact_nested(value);
        }
    }
}

fn redact_nested(value: &mut Value) {
    match value {
        Value::Object(fields) => redact_fields(fields),
        Value::Array(values) => values.iter_mut().for_each(redact_nested),
        _ => {}
    }
}

pub fn level_name(level: Level) -> &'static str {
    match level {
        Level::Trace => "trace",
        Level::Debug => "debug",
        Level::Info => "info",
        Level::Warn => "warn",
        Level::Error => "error",
        Level::Silent => "silent",
    }
}

pub fn pino_level(level: Level) -> u8 {
    match level {
        Level::Trace => 10,
        Level::Debug => 20,
        Level::Info => 30,
        Level::Warn => 40,
        Level::Error => 50,
        Level::Silent => u8::MAX,
    }
}

pub fn loglevel_number(level: Level) -> u8 {
    level as u8
}

fn winston_level(level: Level) -> &'static str {
    if level == Level::Trace {
        "silly"
    } else {
        level_name(level)
    }
}
