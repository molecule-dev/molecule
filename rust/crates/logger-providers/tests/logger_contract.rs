use std::{
    fs, io,
    num::{NonZeroU64, NonZeroUsize},
    path::Path,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{Json, Router, extract::State, routing::post};
use http::{HeaderMap, StatusCode};
use molecule_api::{
    activity::{self, ActivityEvent, ActivitySink, ActivityStatus, ActivityType},
    bond::Registry,
    config::{ConfigProvider, Values},
    logger::{Entry, LOGGER, Level, Log, Logger},
    secrets::SecretValue,
};
use molecule_api_logger_providers::{
    Console, ConsoleActivity, Destination, Format, InvalidLoggerName, Loglevel, Options, Pino,
    PinoOptions, Stream, StructuredLogger, Transport, Winston, WinstonFile, WinstonHttp,
    WinstonHttpBatch, WinstonHttpOptions, WinstonOptions, loglevel_number,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

#[test]
fn winston_tailable_file_preserves_records_and_bounds_retention() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("rust.log");
    let writer = WinstonFile::tailable(path.clone(), NonZeroU64::new(8).unwrap(), 3).unwrap();
    for line in ["rust-first", "rust-second"] {
        writer.write_line(Level::Info, line).unwrap();
    }
    let oldest = directory.path().join("rust2.log");
    fs::create_dir(&oldest).unwrap();
    assert_eq!(
        writer
            .write_line(Level::Info, "rust-third")
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidInput
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "rust-second\n");
    fs::remove_dir(&oldest).unwrap();
    for line in ["rust-third", "rust-fourth"] {
        writer.write_line(Level::Info, line).unwrap();
    }
    assert_eq!(fs::read_to_string(path).unwrap(), "rust-fourth\n");
    assert_eq!(
        fs::read_to_string(directory.path().join("rust1.log")).unwrap(),
        "rust-third\n"
    );
    assert_eq!(
        fs::read_to_string(directory.path().join("rust2.log")).unwrap(),
        "rust-second\n"
    );
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 3);
}

#[test]
#[ignore = "requires installing the exact published Winston provider"]
fn winston_tailable_retention_matches_the_published_file_transport() {
    let module = std::env::var_os("MOLECULE_TEST_WINSTON_JS_MODULE").unwrap();
    let local = tempfile::tempdir().unwrap();
    let published = tempfile::tempdir().unwrap();
    let first = "rust-full-record-".repeat(40);
    let names = ["rust.log", "rust1.log", "rust2.log"];
    for dir in [local.path(), published.path()] {
        for (name, message) in names
            .iter()
            .zip([first.as_str(), "rust-archive", "rust-expired"])
        {
            fs::write(dir.join(name), format!("{}\n", json!({"message": message}))).unwrap();
        }
    }
    let logger = StructuredLogger::with_winston_options(WinstonOptions {
        transports: Some(vec![Transport {
            destination: Arc::new(
                WinstonFile::tailable(
                    local.path().join(names[0]),
                    NonZeroU64::new(512).unwrap(),
                    3,
                )
                .unwrap(),
            ),
            minimum: None,
        }]),
        ..Default::default()
    });
    logger
        .try_emit(Entry {
            level: Level::Info,
            message: "rust-new-record",
            fields: &Map::new(),
        })
        .unwrap();
    let native = names.map(|name| {
        fs::read_to_string(local.path().join(name))
            .unwrap()
            .lines()
            .map(|line| {
                let row: Value = serde_json::from_str(line).unwrap();
                row["message"].as_str().unwrap().to_owned()
            })
            .collect::<Vec<_>>()
    });
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/winston-file-reference.mjs"
        ))
        .arg(module)
        .arg(published.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published Winston file transport exited with {}",
        output.status
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(json!(native), reference);
    assert_eq!(
        reference,
        json!([["rust-new-record"], [first], ["rust-archive"]])
    );
}

#[test]
fn console_forwards_every_enabled_level_with_structured_fields_and_trace_stack() {
    let registry = Arc::new(Registry::default());
    let captured = Arc::new(Capture::default());
    registry.bond(LOGGER, Arc::new(Console::new(captured.clone())));
    let log = Log::new(registry, Level::Trace);
    let fields = object(json!({"details": {"records": 3, "path": "rust-fixture"}}));
    let levels = [
        (Level::Trace, "trace"),
        (Level::Debug, "debug"),
        (Level::Info, "info"),
        (Level::Warn, "warn"),
        (Level::Error, "error"),
    ];
    for (level, message) in levels {
        log.emit(Entry {
            level,
            message,
            fields: &fields,
        });
    }
    log.set_level(Level::Warn);
    log.emit(Entry {
        level: Level::Info,
        message: "below core threshold",
        fields: &fields,
    });
    let records = captured.records.lock().unwrap();
    assert_eq!(records.len(), levels.len());
    for ((destination, json), (level, message)) in records.iter().zip(levels) {
        assert_eq!(*destination, level);
        let record: Value = serde_json::from_str(json).unwrap();
        assert_eq!(record["level"], message);
        assert_eq!(record["message"], message);
        assert_eq!(record["fields"], json!(fields));
        if level == Level::Trace {
            assert!(
                record["stack"]
                    .as_str()
                    .is_some_and(|stack| !stack.is_empty())
            );
        } else {
            assert!(record.get("stack").is_none());
        }
    }
}

#[test]
fn console_terminal_routes_trace_and_warnings_to_stderr() {
    const CHILD: &str = "MOLECULE_RUST_CONSOLE_CONTRACT_CHILD";
    const LEVELS: [(Level, &str); 5] = [
        (Level::Trace, "rust-trace"),
        (Level::Debug, "rust-debug"),
        (Level::Info, "rust-info"),
        (Level::Warn, "rust-warn"),
        (Level::Error, "rust-error"),
    ];
    if let Some(provider) = std::env::var_os(CHILD) {
        let console = Console::default();
        let loglevel = Loglevel::default();
        let logger: &dyn Logger = if provider == "loglevel" {
            loglevel.provider()
        } else {
            &console
        };
        for (level, message) in LEVELS {
            logger.emit(Entry {
                level,
                message,
                fields: &Map::new(),
            });
        }
        return;
    }
    let messages = |stream: &[u8]| {
        String::from_utf8_lossy(stream)
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .map(|record| record["message"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    for provider in ["console", "loglevel"] {
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "console_terminal_routes_trace_and_warnings_to_stderr",
                "--nocapture",
            ])
            .env(CHILD, provider)
            .output()
            .unwrap();
        assert!(child.status.success());
        assert_eq!(messages(&child.stdout), ["rust-debug", "rust-info"]);
        assert_eq!(
            messages(&child.stderr),
            ["rust-trace", "rust-warn", "rust-error"]
        );
    }
}

#[test]
fn console_and_loglevel_follow_the_core_threshold_and_keep_structured_fields() {
    let registry = Arc::new(Registry::default());
    let captured = Arc::new(Capture::default());
    let provider = Arc::new(StructuredLogger::loglevel(captured.clone()));
    registry.bond(LOGGER, provider.clone());
    let log = Log::new(registry, Level::Info);
    let fields = object(json!({"requestId":"rust-safe-context","detail":{"active":true}}));
    for (level, message) in [
        (Level::Trace, "trace"),
        (Level::Debug, "debug"),
        (Level::Info, "info"),
    ] {
        log.emit(Entry {
            level,
            message,
            fields: &fields,
        });
    }
    log.set_level(Level::Debug);
    log.emit(Entry {
        level: Level::Debug,
        message: "enabled core debug",
        fields: &fields,
    });
    provider.set_level(Level::Warn);
    log.emit(Entry {
        level: Level::Info,
        message: "provider override",
        fields: &fields,
    });
    assert_eq!(provider.level(), Level::Warn);
    let records = captured.records.lock().unwrap();
    assert_eq!(records.len(), 2);
    let entry: Value = serde_json::from_str(&records[1].1).unwrap();
    assert_eq!(
        entry,
        json!({"level":"debug","message":"enabled core debug","fields":fields})
    );
    assert_eq!(loglevel_number(Level::Trace), 0);
    assert_eq!(loglevel_number(Level::Silent), 5);
}

#[test]
fn loglevel_names_share_thresholds_within_an_application() {
    let first_logs = Arc::new(Capture::default());
    let second_logs = Arc::new(Capture::default());
    let first = Loglevel::new(first_logs.clone());
    let second = Loglevel::new(second_logs.clone());
    let read = first.create_logger(Some("rust-shared-name"), None).unwrap();
    let renamed = first
        .create_logger(Some("rust-shared-name"), Some(Level::Warn))
        .unwrap();
    let separate = second
        .create_logger(Some("rust-shared-name"), None)
        .unwrap();
    assert!(matches!(
        first.create_logger(Some(""), None),
        Err(InvalidLoggerName)
    ));
    assert_eq!(read.level(), Level::Warn);
    assert_eq!(renamed.level(), Level::Warn);
    assert_eq!(separate.level(), Level::Trace);
    assert_eq!(first.provider().level(), Level::Trace);
    let default = first.create_logger(None, Some(Level::Error)).unwrap();
    assert_eq!(first.provider().level(), Level::Error);
    assert_eq!(default.level(), Level::Error);
    first.create_logger(Some("molecule"), None).unwrap();
    assert_eq!(default.level(), Level::Trace);

    let fields = Map::new();
    for (logger, level, message) in [
        (&read, Level::Info, "rust-filtered"),
        (&renamed, Level::Warn, "rust-first"),
        (&separate, Level::Info, "rust-second"),
    ] {
        logger.emit(Entry {
            level,
            message,
            fields: &fields,
        });
    }
    for (captured, message) in [(first_logs, "rust-first"), (second_logs, "rust-second")] {
        let records = captured.records.lock().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(&records[0].1).unwrap()["message"],
            message
        );
    }
}

#[test]
fn loglevel_default_threshold_round_trips_all_levels_and_preserves_trace_details() {
    let captured = Arc::new(Capture::default());
    let default = Loglevel::new(captured.clone());
    let handle = default.create_logger(None, None).unwrap();
    let levels = [
        Level::Trace,
        Level::Debug,
        Level::Info,
        Level::Warn,
        Level::Error,
        Level::Silent,
    ];
    for (number, level) in levels.into_iter().enumerate() {
        assert_eq!(usize::from(loglevel_number(level)), number);
        default.set_level(level);
        assert_eq!(default.level(), level);
        assert_eq!(handle.level(), level);
    }
    let context = object(json!({"component": "rust-loglevel-fixture"}));
    let entry = Entry {
        level: Level::Trace,
        message: "rust-trace",
        fields: &context,
    };
    default.provider().emit(entry);
    assert!(captured.records.lock().unwrap().is_empty());
    default.set_level(Level::Trace);
    handle.emit(entry);
    let records = captured.records.lock().unwrap();
    assert_eq!(records.len(), 1);
    let trace: Value = serde_json::from_str(&records[0].1).unwrap();
    assert_eq!(trace["message"], "rust-trace");
    assert_eq!(trace["fields"], json!(context));
    assert!(
        trace["stack"]
            .as_str()
            .is_some_and(|stack| !stack.is_empty())
    );
}

#[test]
fn pino_child_and_winston_transports_preserve_context_and_redact_sensitive_fields() {
    let pino_dest = Arc::new(Capture::default());
    let pino = StructuredLogger::pino(Some("rust-api".into()), false, pino_dest.clone());
    let child=pino.child(object(json!({"requestId":"rust-request","tenant":"parent","meta":{"Authorization":"synthetic-authorization"}})));
    let fields = object(json!({
        "tenant":"child","secret":"synthetic-secret","items":[{"private_key":"synthetic-key","value":3}],
        "error":{"type":"fixture","message":"failed safely","stack":"trace line"},"level":999,
    }));
    child.emit(Entry {
        level: Level::Error,
        message: "Could not process",
        fields: &fields,
    });
    let buffer = pino_dest.records.lock().unwrap();
    let line: Value = serde_json::from_str(&buffer[0].1).unwrap();
    assert_eq!(line["level"], 50);
    assert_eq!(line["msg"], "Could not process");
    assert_eq!(line["name"], "rust-api");
    assert_eq!(line["requestId"], "rust-request");
    assert_eq!(line["tenant"], "child");
    assert_eq!(line["secret"], "[redacted]");
    assert_eq!(line["meta"]["Authorization"], "[redacted]");
    assert_eq!(line["items"][0]["private_key"], "[redacted]");
    assert_eq!(line["items"][0]["value"], 3);
    assert_eq!(line["error"]["stack"], "trace line");
    assert!(line["time"].as_i64().is_some());
    assert!(!buffer[0].1.contains("synthetic-"));

    let first = Arc::new(Capture::default());
    let second = Arc::new(Capture::default());
    let winston = StructuredLogger::winston(
        false,
        vec![
            Transport {
                destination: first.clone(),
                minimum: None,
            },
            Transport {
                destination: second.clone(),
                minimum: Some(Level::Warn),
            },
        ],
    );
    for level in [Level::Trace, Level::Warn] {
        winston.emit(Entry {
            level,
            message: "rust event",
            fields: &fields,
        });
    }
    let first = first.records.lock().unwrap();
    let second = second.records.lock().unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(second.len(), 1);
    let trace: Value = serde_json::from_str(&first[0].1).unwrap();
    assert_eq!(trace["level"], "silly");
    assert_eq!(trace["message"], "rust event");
    assert!(
        trace["timestamp"]
            .as_str()
            .is_some_and(|stamp| stamp.ends_with('Z'))
    );
    assert_eq!(first[1], second[0]);
    assert!(!second[0].1.contains("synthetic-"));
}

#[test]
fn pino_uses_the_explicit_destination_and_preserves_instance_and_target_levels() {
    let explicit = Arc::new(Capture::default());
    let alternate = Arc::new(Capture::default());
    let transport = Transport {
        destination: alternate.clone(),
        minimum: Some(Level::Trace),
    };
    let logger = StructuredLogger::with_pino_options(PinoOptions {
        name: Some("rust-pino".into()),
        minimum: Some(Level::Warn),
        pretty: true,
        transports: vec![transport.clone()],
        destination: Some(explicit.clone()),
    });
    let fields = object(json!({"phase": "rust-fixture"}));
    let records = |level| Entry {
        level,
        message: "rust-message",
        fields: &fields,
    };
    logger.emit(records(Level::Debug));
    logger.emit(records(Level::Error));
    let output = explicit.records.lock().unwrap();
    assert_eq!(output.len(), 1);
    let record: Value = serde_json::from_str(&output[0].1).unwrap();
    assert_eq!(record["name"], "rust-pino");
    assert_eq!(record["level"], 50);
    assert_eq!(record["pid"], std::process::id());
    assert!(
        record["hostname"]
            .as_str()
            .is_some_and(|host| !host.is_empty())
    );
    assert_eq!(record["phase"], "rust-fixture");
    assert!(alternate.records.lock().unwrap().is_empty());

    let strict = Arc::new(Capture::default());
    let logger = StructuredLogger::with_pino_options(PinoOptions {
        transports: vec![
            transport,
            Transport {
                destination: strict.clone(),
                minimum: Some(Level::Error),
            },
        ],
        ..PinoOptions::default()
    });
    logger.emit(records(Level::Trace));
    let child = logger.child(Map::new());
    logger.set_level(Level::Warn);
    child.emit(records(Level::Info));
    child.emit(records(Level::Error));
    assert_eq!(alternate.records.lock().unwrap().len(), 2);
    assert_eq!(strict.records.lock().unwrap().len(), 1);
}

#[test]
#[ignore = "requires installing the exact published Pino provider"]
fn pino_matches_published_json_records_and_destination_precedence() {
    let captured = Arc::new(Capture::default());
    let unused = Arc::new(Capture::default());
    let scoped = StructuredLogger::with_pino_options(PinoOptions {
        name: Some("rust-pino".to_owned()),
        minimum: Some(Level::Warn),
        pretty: true,
        transports: vec![Transport {
            destination: unused.clone(),
            minimum: None,
        }],
        destination: Some(captured.clone()),
    });
    let passthrough = StructuredLogger::with_pino_options(PinoOptions {
        destination: Some(captured.clone()),
        ..Default::default()
    });
    for (logger, level, message, fields) in [
        (&scoped, Level::Info, "rust-suppressed", json!({})),
        (
            &scoped,
            Level::Warn,
            "rust-attempt 7",
            json!({"region": "rust-region"}),
        ),
        (
            &scoped,
            Level::Error,
            "rust-lookup",
            json!({"phase": "rust-fixture"}),
        ),
        (
            &passthrough,
            Level::Trace,
            "rust-trace",
            json!({"nested": {"valid": true}}),
        ),
        (&passthrough, Level::Debug, "rust-debug", json!({})),
        (&passthrough, Level::Info, "rust-info", json!({})),
        (
            &passthrough,
            Level::Error,
            "rust-error",
            json!({"error": {
                "type": "Error",
                "message": "rust-synthetic-error",
                "stack": "Error: rust-synthetic-error"
            }}),
        ),
    ] {
        logger.emit(Entry {
            level,
            message,
            fields: &object(fields),
        });
    }
    assert!(unused.records.lock().unwrap().is_empty());
    let native: Vec<Value> = captured
        .records
        .lock()
        .unwrap()
        .iter()
        .map(|(_, line)| {
            let mut record = object(serde_json::from_str(line).unwrap());
            assert!(record.remove("time").unwrap().as_u64().unwrap() > 0);
            assert_eq!(record.remove("pid").unwrap(), std::process::id());
            assert!(
                !record
                    .remove("hostname")
                    .unwrap()
                    .as_str()
                    .unwrap()
                    .is_empty()
            );
            Value::Object(record)
        })
        .collect();
    assert_eq!(
        native,
        serde_json::from_str::<Vec<Value>>(&published_pino("json", &[])).unwrap()
    );

    let pretty = Arc::new(Capture::default());
    let logger = StructuredLogger::pino(Some("rust-pino".to_owned()), true, pretty.clone());
    let fields = object(json!({
        "nested": {"count": 2}, "phase": "rust-phase", "hostname": "rust-host", "pid": 42
    }));
    let before = chrono::Utc::now();
    logger.emit(Entry {
        level: Level::Warn,
        message: "rust-pretty",
        fields: &fields,
    });
    let published = published_pino("pretty", &[]);
    let after = chrono::Utc::now();
    let records = pretty.records.lock().unwrap();
    let check_time = |line: &str| {
        let time =
            chrono::NaiveTime::parse_from_str(line.strip_prefix('[').unwrap(), "%H:%M:%S").unwrap();
        assert!(
            [before.date_naive(), after.date_naive()]
                .into_iter()
                .any(|day| {
                    (before.timestamp()..=after.timestamp())
                        .contains(&day.and_time(time).and_utc().timestamp())
                })
        );
    };
    let (native_time, native) = records[0].1.split_once("] ").unwrap();
    let (published_time, published) = published.trim_end_matches('\n').split_once("] ").unwrap();
    check_time(native_time);
    check_time(published_time);
    assert_eq!(native, published);
}

fn published_pino(format: &str, arguments: &[&Path]) -> String {
    let published = std::env::var_os("MOLECULE_TEST_PINO_JS_MODULE").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/pino-stream-reference.mjs");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("TZ", "Asia/Kolkata")
        .arg(script)
        .arg(published)
        .arg(format)
        .args(arguments)
        .output()
        .expect("run the isolated published Pino fixture");
    assert!(output.status.success(), "published Pino fixture failed");
    String::from_utf8(output.stdout).unwrap()
}

#[test]
#[ignore = "requires installing the exact published Pino provider"]
fn pino_matches_published_pretty_error_and_stack_layout() {
    let captured = Arc::new(Capture::default());
    let logger = StructuredLogger::pino(Some("rust-pino".to_owned()), true, captured.clone());
    let error = json!({
        "type": "Error",
        "message": "rust-failure",
        "stack": "Error: rust-failure\n    at rust-fixture"
    });
    for (message, fields) in [
        ("rust-error", json!({"phase": "rust-fixture", "err": error})),
        ("rust-readable-error", json!({"error": error})),
    ] {
        logger.emit(Entry {
            level: Level::Error,
            message,
            fields: &object(fields),
        });
    }
    let without_timestamps = |output: &str| {
        output
            .lines()
            .map(|line| {
                if let Some((time, text)) = line
                    .strip_prefix('[')
                    .and_then(|line| line.split_once("] "))
                {
                    assert!(chrono::NaiveTime::parse_from_str(time, "%H:%M:%S").is_ok());
                    text
                } else {
                    line
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    let records = captured.records.lock().unwrap();
    assert_eq!(records.len(), 2);
    let native = format!("{}\n{}", records[0].1, records[1].1);
    let published = published_pino("pretty-errors", &[]);
    assert_eq!(without_timestamps(&native), without_timestamps(&published));
}

#[test]
#[ignore = "requires installing the exact published Pino provider"]
fn pino_matches_published_file_targets_and_initialized_children() {
    let directory = tempfile::tempdir().unwrap();
    let [native_all, native_errors, native_default, native_single] = [
        "rust-native-all.ndjson",
        "rust-native-errors.ndjson",
        "rust-native-default.ndjson",
        "rust-native-single.ndjson",
    ]
    .map(|name| directory.path().join(name));
    let [
        published_all,
        published_errors,
        published_default,
        published_single,
    ] = [
        "rust-published-all.ndjson",
        "rust-published-errors.ndjson",
        "rust-published-default.ndjson",
        "rust-published-single.ndjson",
    ]
    .map(|name| directory.path().join(name));
    let logger = StructuredLogger::with_pino_options(PinoOptions {
        transports: vec![
            Transport {
                destination: Arc::new(Stream::append(&native_all).unwrap()),
                minimum: Some(Level::Trace),
            },
            Transport {
                destination: Arc::new(Stream::append(&native_errors).unwrap()),
                minimum: Some(Level::Error),
            },
            Transport {
                destination: Arc::new(Stream::append(&native_default).unwrap()),
                minimum: None,
            },
        ],
        ..Default::default()
    });
    for (level, message) in [
        (Level::Trace, "rust-transport-trace"),
        (Level::Debug, "rust-transport-debug"),
        (Level::Info, "rust-transport-info"),
        (Level::Error, "rust-transport-error"),
    ] {
        logger
            .try_emit(Entry {
                level,
                message,
                fields: &Map::new(),
            })
            .unwrap();
    }
    StructuredLogger::with_pino_options(PinoOptions {
        transports: vec![Transport {
            destination: Arc::new(Stream::append(&native_single).unwrap()),
            minimum: None,
        }],
        ..Default::default()
    })
    .try_emit(Entry {
        level: Level::Trace,
        message: "rust-single-target-trace",
        fields: &Map::new(),
    })
    .unwrap();
    assert!(
        published_pino(
            "transports",
            &[
                &published_all,
                &published_errors,
                &published_default,
                &published_single
            ]
        )
        .is_empty()
    );
    let records = |output: &str| {
        output
            .lines()
            .filter(|line| line.starts_with('{'))
            .map(|line| {
                let mut fields = object(serde_json::from_str(line).unwrap());
                for name in ["time", "hostname", "pid"] {
                    assert!(fields.remove(name).is_some());
                }
                fields
            })
            .collect::<Vec<_>>()
    };
    for (native, published, count) in [
        (native_all, published_all, 4),
        (native_errors, published_errors, 1),
        (native_default, published_default, 2),
        (native_single, published_single, 1),
    ] {
        let expected = records(&fs::read_to_string(published).unwrap());
        assert_eq!(expected.len(), count);
        assert_eq!(records(&fs::read_to_string(native).unwrap()), expected);
    }
    let expected = records(&published_pino("shared", &[]));
    assert_eq!(expected.len(), 2);
    assert_eq!(records(&native_pino_default("production")), expected);
}

#[test]
fn pino_pretty_renders_named_color_labels_and_excludes_process_fields() {
    let destination = Arc::new(Capture::default());
    let logger = StructuredLogger::new(Options {
        name: Some("rust-pino".into()),
        format: Format::PinoPretty,
        transports: vec![Transport {
            destination: destination.clone(),
            minimum: None,
        }],
        ..Options::default()
    });
    let fields = object(json!({
        "hostname": "rust-host",
        "nested": {"count": 2},
        "phase": "rust-phase",
        "pid": 42,
    }));
    logger.emit(Entry {
        level: Level::Warn,
        message: "rust-message",
        fields: &fields,
    });
    let lines = destination.records.lock().unwrap();
    let (timestamp, rendered) = lines[0].1.split_once("] ").unwrap();
    assert!(chrono::NaiveTime::parse_from_str(&timestamp[1..], "%H:%M:%S").is_ok());
    assert_eq!(
        rendered,
        "\x1b[33mWARN\x1b[39m (rust-pino): \x1b[36mrust-message\x1b[39m\n    \x1b[35mnested\x1b[39m: {\n      \"count\": 2\n    }\n    \x1b[35mphase\x1b[39m: \"rust-phase\""
    );
}

#[test]
fn pino_default_resolves_application_mode_once_for_the_provider_and_children() {
    struct Mode(AtomicBool);

    impl ConfigProvider for Mode {
        fn get(&self, name: &str) -> Option<SecretValue> {
            (name == "NODE_ENV").then(|| {
                SecretValue::new(if self.0.load(Ordering::Relaxed) {
                    "production"
                } else {
                    "development"
                })
            })
        }

        fn get_all(&self) -> Values {
            Values::from([("NODE_ENV".to_owned(), self.get("NODE_ENV").unwrap())])
        }
    }

    if let Some(mode) = std::env::var_os(PINO_CONTRACT_CHILD) {
        let config = Arc::new(Mode(AtomicBool::new(false)));
        let provider = Pino::new(config.clone());
        config.0.store(mode == "production", Ordering::Relaxed);
        let child = provider.child(object(json!({"request": "rust-pino-request"})));
        config.0.store(mode != "production", Ordering::Relaxed);
        child.emit(Entry {
            level: Level::Trace,
            message: "rust-pino-child",
            fields: &Map::new(),
        });
        provider.emit(Entry {
            level: Level::Error,
            message: "rust-pino-provider",
            fields: &Map::new(),
        });
        return;
    }

    for mode in ["production", "development"] {
        let output = native_pino_default(mode);
        if mode == "production" {
            let records = output
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .collect::<Vec<_>>();
            assert_eq!(records.len(), 2);
            assert_eq!(records[0]["level"], 10);
            assert_eq!(records[0]["msg"], "rust-pino-child");
            assert_eq!(records[0]["request"], "rust-pino-request");
            assert_eq!(records[1]["level"], 50);
            assert_eq!(records[1]["msg"], "rust-pino-provider");
            assert!(records[1].get("request").is_none());
        } else {
            assert!(output.contains("\x1b[90mTRACE\x1b[39m: \x1b[36mrust-pino-child\x1b[39m"));
            assert!(output.contains("\x1b[31mERROR\x1b[39m: \x1b[36mrust-pino-provider\x1b[39m"));
        }
    }
}

const PINO_CONTRACT_CHILD: &str = "MOLECULE_RUST_PINO_CONTRACT_CHILD";

fn native_pino_default(mode: &str) -> String {
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "pino_default_resolves_application_mode_once_for_the_provider_and_children",
            "--nocapture",
        ])
        .env_clear()
        .env(PINO_CONTRACT_CHILD, mode)
        .output()
        .unwrap();
    assert!(child.status.success());
    assert!(child.stderr.is_empty());
    String::from_utf8(child.stdout).unwrap()
}

#[test]
fn console_stream_writes_complete_private_file_records() {
    let path = std::env::temp_dir().join(format!("rust-logger-{}.ndjson", Uuid::new_v4().simple()));
    let destination = Arc::new(Stream::append(&path).unwrap());
    let logger = StructuredLogger::new(Options {
        format: Format::Console,
        transports: vec![Transport {
            destination,
            minimum: None,
        }],
        ..Options::default()
    });
    std::thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(|| {
                logger.emit(Entry {
                    level: Level::Info,
                    message: "single\nrecord",
                    fields: &Map::new(),
                });
            });
        }
    });
    let text = fs::read_to_string(&path).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    fs::remove_file(&path).unwrap();
    assert_eq!(text.lines().count(), 3);
    for line in text.lines() {
        assert_eq!(
            serde_json::from_str::<Value>(line).unwrap()["message"],
            "single\nrecord"
        );
    }
}

#[tokio::test]
async fn console_activity_prints_outcomes_without_recipients_or_sensitive_payloads() {
    let registry = Arc::new(Registry::default());
    let captured = Arc::new(Capture::default());
    let provider = Arc::new(StructuredLogger::new(Options {
        transports: vec![Transport {
            destination: captured.clone(),
            minimum: None,
        }],
        ..Options::default()
    }));
    registry.bond(LOGGER, provider);
    let sink = ConsoleActivity::new(Arc::new(Log::new(registry, Level::Info)));
    sink.record(activity_fixture()).await.unwrap();
    let records = captured.records.lock().unwrap();
    assert_eq!(records.len(), 1);
    let line = &records[0].1;
    assert!(!line.contains("synthetic") && !line.contains("example.test"));
    let value: Value = serde_json::from_str(line).unwrap();
    assert_eq!(value["message"], "[activity] webhook delivered");
    assert_eq!(
        value["fields"],
        json!({"id":"rust-webhook-record","type":"webhook","status":"delivered","timestamp":"2026-12-08T06:00:00.000+01:00"})
    );
}

#[tokio::test]
async fn console_activity_falls_back_when_the_current_logger_cannot_write() {
    const CHILD: &str = "MOLECULE_RUST_ACTIVITY_CONTRACT_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let registry = Arc::new(Registry::default());
        let captured = Arc::new(Capture::default());
        registry.bond(LOGGER, Arc::new(Console::new(captured.clone())));
        activity::set_sink(
            &registry,
            Arc::new(ConsoleActivity::for_application(&registry)),
        )
        .unwrap();
        registry.bond(LOGGER, Arc::new(Console::new(Arc::new(Unavailable))));
        activity::record(&registry, activity_fixture()).await;
        assert!(captured.records.lock().unwrap().is_empty());
        let ownership = Arc::downgrade(&registry);
        drop(registry);
        assert!(ownership.upgrade().is_none());
        return;
    }
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "console_activity_falls_back_when_the_current_logger_cannot_write",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("LOG_LEVEL", "info")
        .output()
        .unwrap();
    assert!(child.status.success());
    assert_eq!(
        String::from_utf8_lossy(&child.stderr),
        "Activity logger failed.\n"
    );
    let stdout = String::from_utf8_lossy(&child.stdout);
    assert_eq!(stdout.matches("[activity] webhook delivered").count(), 1);
    assert!(!stdout.contains("synthetic") && !stdout.contains("rust-webhook-record"));
}

#[tokio::test]
#[ignore = "requires installing the exact published console activity bond"]
async fn console_activity_matches_the_published_metadata_contract() {
    let modules = std::env::var_os("MOLECULE_TEST_ACTIVITY_JS_PACKAGES")
        .expect("set MOLECULE_TEST_ACTIVITY_JS_PACKAGES to the package directory");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/activity-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .arg(modules)
        .output()
        .unwrap();
    assert!(output.status.success(), "published activity fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let registry = Arc::new(Registry::default());
    let captured = Arc::new(Capture::default());
    registry.bond(LOGGER, Arc::new(Console::new(captured.clone())));
    let log = Arc::new(Log::new(registry, Level::Info));
    let sink = ConsoleActivity::new(log.clone());
    sink.record(activity_fixture()).await.unwrap();
    let mut sparse = activity_fixture();
    sparse.id = "rust-email-record".into();
    sparse.category = ActivityType::Email;
    sparse.status = ActivityStatus::Captured;
    sparse.recipient = None;
    sparse.summary = None;
    sparse.payload = None;
    sparse.result = None;
    sink.record(sparse).await.unwrap();
    log.set_level(Level::Warn);
    sink.record(activity_fixture()).await.unwrap();

    let actual: Vec<Value> = captured
        .records
        .lock()
        .unwrap()
        .iter()
        .map(|(level, line)| {
            assert_eq!(*level, Level::Info);
            let record: Value = serde_json::from_str(line).unwrap();
            json!([record["message"], record["fields"]])
        })
        .collect();
    assert_eq!(json!(actual), reference["received"]);
    assert_eq!(
        reference["fallback"],
        json!(["Activity logger failed.", "[activity] webhook delivered"])
    );
    assert_eq!(reference["brokenConsole"], "resolved");
}

fn activity_fixture() -> ActivityEvent {
    ActivityEvent {
        id: "rust-webhook-record".into(),
        category: ActivityType::Webhook,
        status: ActivityStatus::Delivered,
        recipient: Some("rust-customer@example.test".into()),
        summary: Some("synthetic-description-with-private-information".into()),
        payload: Some(json!({"code":"synthetic-code"})),
        result: Some(json!({"value":"synthetic-provider-result"})),
        timestamp: "2026-12-08T06:00:00.000+01:00".into(),
    }
}

#[test]
#[ignore = "requires installing the exact published Winston bond"]
fn winston_matches_published_stream_formats_and_level_overrides() {
    let module = std::env::var_os("MOLECULE_TEST_WINSTON_JS_MODULE")
        .expect("set MOLECULE_TEST_WINSTON_JS_MODULE to the published Winston entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/winston-reference.mjs");
    let output = Command::new("node")
        .arg(fixture)
        .arg(module)
        .env("TZ", "UTC")
        .output()
        .unwrap();
    assert!(output.status.success(), "published Winston fixture failed");
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();

    let (inherited, overridden, console, silent) = (
        Arc::new(Capture::default()),
        Arc::new(Capture::default()),
        Arc::new(Capture::default()),
        Arc::new(Capture::default()),
    );
    let transport = |destination: &Arc<Capture>, minimum| Transport {
        destination: destination.clone(),
        minimum,
    };
    let json_logger = StructuredLogger::with_winston_options(WinstonOptions {
        minimum: Some(Level::Warn),
        transports: Some(vec![
            transport(&inherited, None),
            transport(&overridden, Some(Level::Debug)),
        ]),
        ..WinstonOptions::default()
    });
    let console_logger = StructuredLogger::with_winston_options(WinstonOptions {
        pretty: true,
        transports: Some(vec![transport(&console, None)]),
        ..WinstonOptions::default()
    });
    let silent_logger = StructuredLogger::with_winston_options(WinstonOptions {
        minimum: Some(Level::Silent),
        transports: Some(vec![transport(&silent, Some(Level::Trace))]),
        ..WinstonOptions::default()
    });
    let fields = object(json!({"fixture": "rust-stream"}));
    for (level, message) in [
        (Level::Trace, "rust-trace"),
        (Level::Debug, "rust-debug"),
        (Level::Info, "rust-info"),
        (Level::Warn, "rust-warn"),
        (Level::Error, "rust-error"),
    ] {
        let entry = Entry {
            level,
            message,
            fields: &fields,
        };
        json_logger.emit(entry);
        console_logger.emit(entry);
        silent_logger.emit(entry);
    }
    let compact = |sink: &Capture| -> Vec<Value> {
        sink.records
            .lock()
            .unwrap()
            .iter()
            .map(|(_, line)| {
                let mut record: Map<String, Value> = serde_json::from_str(line).unwrap();
                let timestamp = record.remove("timestamp").unwrap();
                assert!(
                    timestamp
                        .as_str()
                        .unwrap()
                        .parse::<chrono::DateTime<chrono::Utc>>()
                        .is_ok()
                );
                Value::Object(record)
            })
            .collect()
    };
    let console: Vec<_> = console
        .records
        .lock()
        .unwrap()
        .iter()
        .map(|(_, line)| line[9..].to_owned())
        .collect();
    assert_eq!(
        json!({
            "inherited": compact(&inherited),
            "overridden": compact(&overridden),
            "console": console,
            "silent": silent.records.lock().unwrap().len(),
        }),
        reference
    );
}

#[test]
#[ignore = "requires installing the exact published Winston bond"]
fn winston_console_clock_matches_published_logger_outside_utc() {
    const CHILD: &str = "MOLECULE_RUST_WINSTON_CLOCK_CHILD";
    const ZONE: &str = "Asia/Kolkata";
    if std::env::var_os(CHILD).is_some() {
        StructuredLogger::with_winston_options(WinstonOptions {
            pretty: true,
            ..Default::default()
        })
        .try_emit(Entry {
            level: Level::Trace,
            message: "rust-trace",
            fields: &object(json!({"fixture": "rust-stream"})),
        })
        .unwrap();
        return;
    }

    let before = chrono::Utc::now().timestamp();
    let native = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "winston_console_clock_matches_published_logger_outside_utc",
            "--ignored",
            "--nocapture",
        ])
        .env_clear()
        .env("TZ", ZONE)
        .env(CHILD, "1")
        .output()
        .unwrap();
    let published = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env("TZ", ZONE)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/winston-reference.mjs"))
        .arg(std::env::var_os("MOLECULE_TEST_WINSTON_JS_MODULE").unwrap())
        .arg("clock")
        .output()
        .unwrap();
    let after = chrono::Utc::now().timestamp();
    assert!(native.status.success() && published.status.success());

    let native = String::from_utf8(native.stdout).unwrap();
    let native = native
        .lines()
        .find(|line| line.contains("\x1b[35msilly"))
        .unwrap();
    let published = String::from_utf8(published.stdout).unwrap();
    let (native_time, native_message) = native.split_once(" \x1b[").unwrap();
    let (published_time, published_message) = published.split_once(" \x1b[").unwrap();
    let offset = chrono::FixedOffset::east_opt(5 * 3600 + 30 * 60).unwrap();
    for time in [native_time, published_time] {
        assert!((before..=after).any(|second| {
            chrono::DateTime::from_timestamp_secs(second)
                .unwrap()
                .with_timezone(&offset)
                .format("%H:%M:%S")
                .to_string()
                == time
        }));
    }
    assert_eq!(native_message, published_message);
}

#[tokio::test]
#[ignore = "requires installing the exact published Winston bond"]
async fn winston_http_matches_the_published_transport_on_loopback() {
    let module = std::env::var_os("MOLECULE_TEST_WINSTON_JS_MODULE")
        .expect("set MOLECULE_TEST_WINSTON_JS_MODULE to the published Winston entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/winston-http-reference.mjs");
    let received = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/rust-winston", post(record_remote_log))
        .with_state(received.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-winston", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let endpoint = endpoint.clone();
        move || {
            Command::new("node")
                .arg(fixture)
                .arg(module)
                .arg(endpoint)
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published Winston HTTP delivery failed"
    );
    let mut published = std::mem::take(&mut *received.lock().unwrap());
    published.sort_by_key(|event: &Value| event["message"].to_string());
    assert_eq!(published.len(), 2);

    let transport = Arc::new(
        WinstonHttp::new(
            &endpoint,
            WinstonHttpOptions {
                authorization: Some(SecretValue::new("Bearer rust-winston-fixture")),
                ..WinstonHttpOptions::default()
            },
        )
        .unwrap(),
    );
    let logger = StructuredLogger::with_winston_options(WinstonOptions {
        transports: Some(vec![Transport {
            destination: transport.clone(),
            minimum: None,
        }]),
        ..WinstonOptions::default()
    });
    let fields = object(json!({"fixture":"rust-local"}));
    let log = |level, message| {
        logger.emit(Entry {
            level,
            message,
            fields: &fields,
        })
    };
    log(Level::Info, "rust-delivered");
    log(Level::Warn, "rust-warned");
    assert!(
        transport
            .flush(std::time::Duration::from_secs(3))
            .await
            .unwrap()
    );
    let mut native = std::mem::take(&mut *received.lock().unwrap());
    native.sort_by_key(|event| event["message"].to_string());
    assert_eq!(native, published);

    assert!(
        transport
            .write_line(Level::Info, "unformatted log line")
            .is_err()
    );
    log(Level::Error, "rust-refused");
    assert!(
        !transport
            .flush(std::time::Duration::from_secs(3))
            .await
            .unwrap()
    );
    log(Level::Info, "rust-recovered");
    assert!(
        transport
            .flush(std::time::Duration::from_secs(3))
            .await
            .unwrap()
    );
    assert!(WinstonHttp::new("http://example.test/events", WinstonHttpOptions::default()).is_err());
    server.abort();
}

async fn record_remote_log(
    State(records): State<Arc<Mutex<Vec<Value>>>>,
    headers: HeaderMap,
    Json(mut record): Json<Map<String, Value>>,
) -> StatusCode {
    assert_eq!(headers["content-type"], "application/json");
    assert_eq!(headers["authorization"], "Bearer rust-winston-fixture");
    let timestamp = record.remove("timestamp").unwrap();
    assert!(
        timestamp
            .as_str()
            .unwrap()
            .parse::<chrono::DateTime<chrono::Utc>>()
            .is_ok()
    );
    let failed = record["message"] == "rust-refused";
    records.lock().unwrap().push(Value::Object(record));
    if failed {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    }
}

#[tokio::test]
#[ignore = "requires installing the exact published Winston bond"]
async fn winston_http_batches_match_published_arrays_and_flush_on_deadline() {
    let module = std::env::var_os("MOLECULE_TEST_WINSTON_JS_MODULE")
        .expect("set MOLECULE_TEST_WINSTON_JS_MODULE to the published Winston entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/winston-http-reference.mjs");
    let received = Arc::new(BatchCapture::default());
    let app = Router::new()
        .route("/rust-winston", post(record_remote_batch))
        .with_state(received.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/rust-winston", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let output = tokio::task::spawn_blocking({
        let endpoint = endpoint.clone();
        move || {
            Command::new("node")
                .arg(fixture)
                .arg(module)
                .arg(endpoint)
                .arg("batch")
                .output()
        }
    })
    .await
    .unwrap()
    .unwrap();
    assert!(
        output.status.success(),
        "published Winston HTTP batch failed"
    );
    let published = std::mem::take(&mut *received.batches.lock().unwrap());
    assert_eq!(published.len(), 1);
    assert_eq!(published[0].len(), 2);

    let native = |batch| {
        Arc::new(
            WinstonHttp::new(
                &endpoint,
                WinstonHttpOptions {
                    authorization: Some(SecretValue::new("Bearer rust-winston-fixture")),
                    batch: Some(batch),
                    ..WinstonHttpOptions::default()
                },
            )
            .unwrap(),
        )
    };
    let wrap = |transport: Arc<WinstonHttp>| {
        StructuredLogger::with_winston_options(WinstonOptions {
            transports: Some(vec![Transport {
                destination: transport,
                minimum: None,
            }]),
            ..WinstonOptions::default()
        })
    };
    let fields = object(json!({"fixture":"rust-local"}));
    let fast_batch = native(WinstonHttpBatch {
        max_records: NonZeroUsize::new(2).unwrap(),
        interval: Duration::from_secs(10),
    });
    let logger = wrap(fast_batch.clone());
    logger.emit(Entry {
        level: Level::Info,
        message: "rust-delivered",
        fields: &fields,
    });
    logger.emit(Entry {
        level: Level::Warn,
        message: "rust-warned",
        fields: &fields,
    });
    assert_eq!(received.take_after_arrival().await, published);
    assert!(fast_batch.flush(Duration::from_secs(3)).await.unwrap());

    logger.emit(Entry {
        level: Level::Info,
        message: "rust-flushed",
        fields: &fields,
    });
    assert!(fast_batch.flush(Duration::from_secs(3)).await.unwrap());
    assert_eq!(
        received.take_after_arrival().await[0][0]["message"],
        "rust-flushed"
    );

    let timer = native(WinstonHttpBatch {
        interval: Duration::from_millis(30),
        ..WinstonHttpBatch::default()
    });
    let timed = wrap(timer);
    timed.emit(Entry {
        level: Level::Info,
        message: "rust-timed",
        fields: &fields,
    });
    assert_eq!(
        received.take_after_arrival().await[0][0]["message"],
        "rust-timed"
    );
    drop(timed);
    server.abort();
}

#[derive(Default)]
struct BatchCapture {
    batches: Mutex<Vec<Vec<Value>>>,
    arrival: tokio::sync::Notify,
}

impl BatchCapture {
    async fn take_after_arrival(&self) -> Vec<Vec<Value>> {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let received = std::mem::take(&mut *self.batches.lock().unwrap());
                if !received.is_empty() {
                    return received;
                }
                self.arrival.notified().await;
            }
        })
        .await
        .expect("a Winston batch reached the fixture")
    }
}

async fn record_remote_batch(
    State(received): State<Arc<BatchCapture>>,
    headers: HeaderMap,
    Json(records): Json<Vec<Map<String, Value>>>,
) -> StatusCode {
    assert_eq!(headers["content-type"], "application/json");
    assert_eq!(headers["authorization"], "Bearer rust-winston-fixture");
    let batch = records
        .into_iter()
        .map(|mut record| {
            assert!(record.remove("timestamp").unwrap().is_string());
            Value::Object(record)
        })
        .collect();
    received.batches.lock().unwrap().push(batch);
    received.arrival.notify_one();
    StatusCode::OK
}

struct Unavailable;

impl Destination for Unavailable {
    fn write_line(&self, _level: Level, _record: &str) -> io::Result<()> {
        Err(io::Error::other("synthetic-private-destination-details"))
    }
}

#[derive(Default)]
struct Capture {
    records: Mutex<Vec<(Level, String)>>,
}

impl Destination for Capture {
    fn write_line(&self, level: Level, record: &str) -> io::Result<()> {
        self.records
            .lock()
            .unwrap()
            .push((level, record.to_owned()));
        Ok(())
    }
}

fn object(value: Value) -> Map<String, Value> {
    serde_json::from_value(value).unwrap()
}

#[test]
fn pino_transports_child_levels_and_pretty_errors_match_contract() {
    // Multi-target transports default unspecified minimum to Info; single target passes through Trace.
    let all = Arc::new(Capture::default());
    let errors = Arc::new(Capture::default());
    let default_target = Arc::new(Capture::default());
    let multi = StructuredLogger::with_pino_options(PinoOptions {
        transports: vec![
            Transport {
                destination: all.clone(),
                minimum: Some(Level::Trace),
            },
            Transport {
                destination: errors.clone(),
                minimum: Some(Level::Error),
            },
            Transport {
                destination: default_target.clone(),
                minimum: None,
            },
        ],
        ..Default::default()
    });
    for (level, msg) in [
        (Level::Trace, "t"),
        (Level::Debug, "d"),
        (Level::Info, "i"),
        (Level::Error, "e"),
    ] {
        multi.emit(Entry {
            level,
            message: msg,
            fields: &Map::new(),
        });
    }
    assert_eq!(all.records.lock().unwrap().len(), 4);
    assert_eq!(errors.records.lock().unwrap().len(), 1);
    assert_eq!(default_target.records.lock().unwrap().len(), 2);

    let single_sink = Arc::new(Capture::default());
    let single = StructuredLogger::with_pino_options(PinoOptions {
        transports: vec![Transport {
            destination: single_sink.clone(),
            minimum: None,
        }],
        ..Default::default()
    });
    single.emit(Entry {
        level: Level::Trace,
        message: "single-trace",
        fields: &Map::new(),
    });
    assert_eq!(single_sink.records.lock().unwrap().len(), 1);

    // Child level override does NOT mutate parent or sibling children, and child name overrides parent name.
    let sink = Arc::new(Capture::default());
    let parent = StructuredLogger::pino(Some("parent-svc".into()), false, sink.clone());
    let child_a = parent.child(object(json!({"name": "child-svc"})));
    let child_b = parent.child(Map::new());
    child_a.set_level(Level::Error);
    assert_eq!(parent.level(), Level::Trace);
    assert_eq!(child_a.level(), Level::Error);
    assert_eq!(child_b.level(), Level::Trace);

    child_a.emit(Entry {
        level: Level::Info,
        message: "suppressed-on-child-a",
        fields: &Map::new(),
    });
    child_a.emit(Entry {
        level: Level::Error,
        message: "emitted-on-child-a",
        fields: &Map::new(),
    });
    parent.emit(Entry {
        level: Level::Info,
        message: "emitted-on-parent",
        fields: &Map::new(),
    });
    // Parent set_level still propagates to un-overridden child_b.
    parent.set_level(Level::Warn);
    assert_eq!(child_b.level(), Level::Warn);
    assert_eq!(child_a.level(), Level::Error);
    child_b.emit(Entry {
        level: Level::Info,
        message: "suppressed-on-child-b",
        fields: &Map::new(),
    });

    let records = sink.records.lock().unwrap();
    assert_eq!(records.len(), 2);
    let rec0: Value = serde_json::from_str(&records[0].1).unwrap();
    assert_eq!(rec0["name"], "child-svc");
    assert_eq!(rec0["msg"], "emitted-on-child-a");
    let rec1: Value = serde_json::from_str(&records[1].1).unwrap();
    assert_eq!(rec1["name"], "parent-svc");
    assert_eq!(rec1["msg"], "emitted-on-parent");

    // PinoPretty error formatting includes trailing comma after stack when extra props follow,
    // colors non-object error values, and allows child name override without dropping non-string name.
    let pretty_sink = Arc::new(Capture::default());
    let pretty = StructuredLogger::pino(Some("parent".into()), true, pretty_sink.clone());
    let pretty_child = pretty.child(object(json!({"name": "override-name"})));
    pretty_child.emit(Entry {
        level: Level::Error,
        message: "boom",
        fields: &object(json!({
            "err": {
                "type": "TypeError",
                "message": "bad value",
                "stack": "TypeError: bad value\n    at fixture:1",
                "code": "ERR_BAD"
            },
            "error": "plain-string-error"
        })),
    });
    let pretty_out = &pretty_sink.records.lock().unwrap()[0].1;
    assert!(pretty_out.contains("(override-name)"));
    assert!(pretty_out.contains("at fixture:1,\n      \"code\": \"ERR_BAD\""));
    assert!(pretty_out.contains("\x1b[35merror\x1b[39m: \"plain-string-error\""));

    // Pino::with_destination resolves mode lazily and routes to injected sink.
    struct DevConfig;
    impl ConfigProvider for DevConfig {
        fn get(&self, name: &str) -> Option<SecretValue> {
            (name == "NODE_ENV").then(|| SecretValue::new("production"))
        }
        fn get_all(&self) -> Values {
            Values::new()
        }
    }
    let injected = Arc::new(Capture::default());
    let pino_default = Pino::with_destination(Arc::new(DevConfig), injected.clone());
    pino_default.emit(Entry {
        level: Level::Info,
        message: "from-pino-default",
        fields: &Map::new(),
    });
    let default_line: Value = serde_json::from_str(&injected.records.lock().unwrap()[0].1).unwrap();
    assert_eq!(default_line["msg"], "from-pino-default");
    assert_eq!(default_line["level"], 30);

    // Silent instance suppresses all targets.
    let silent_sink = Arc::new(Capture::default());
    let silent = StructuredLogger::with_pino_options(PinoOptions {
        minimum: Some(Level::Silent),
        transports: vec![Transport {
            destination: silent_sink.clone(),
            minimum: Some(Level::Trace),
        }],
        ..Default::default()
    });
    silent.emit(Entry {
        level: Level::Error,
        message: "muted",
        fields: &Map::new(),
    });
    assert!(silent_sink.records.lock().unwrap().is_empty());
}

#[test]
fn winston_console_formats_stack_strips_reserved_keys_and_enforces_transport_levels() {
    let console_sink = Arc::new(Capture::default());
    let default_winston = Winston::new(console_sink.clone());
    assert_eq!(default_winston.level(), Level::Trace);
    for (level, expected_ansi) in [
        (Level::Trace, "\x1b[35msilly\x1b[39m: trace-msg"),
        (Level::Debug, "\x1b[34mdebug\x1b[39m: debug-msg"),
        (Level::Info, "\x1b[32minfo\x1b[39m: info-msg"),
        (Level::Warn, "\x1b[33mwarn\x1b[39m: warn-msg"),
        (Level::Error, "\x1b[31merror\x1b[39m: error-msg"),
    ] {
        default_winston.emit(Entry {
            level,
            message: &format!("{}-msg", level_name_for_test(level)),
            fields: &Map::new(),
        });
        let lines = console_sink.records.lock().unwrap();
        let last = &lines.last().unwrap().1;
        assert!(last.ends_with(expected_ansi), "got: {last}");
    }

    // Console format extracts string `stack` onto a trailing newline and strips reserved keys from meta JSON.
    let stack_sink = Arc::new(Capture::default());
    let logger = Winston::new(stack_sink.clone());
    logger.emit(Entry {
        level: Level::Error,
        message: "db failed",
        fields: &object(json!({
            "level": "spoofed",
            "message": "spoofed",
            "timestamp": "spoofed",
            "stack": "Error: db failed\n    at query.rs:42",
            "requestId": "req-1"
        })),
    });
    let line = &stack_sink.records.lock().unwrap()[0].1;
    assert!(line.contains("\x1b[31merror\x1b[39m: db failed {\"requestId\":\"req-1\"}\nError: db failed\n    at query.rs:42"));

    // Transport-level override can be MORE verbose than logger level; logger Silent mutes all transports;
    // explicit empty transports suppresses output.
    let inherited = Arc::new(Capture::default());
    let overridden = Arc::new(Capture::default());
    let muted_transport = Arc::new(Capture::default());
    let mixed = StructuredLogger::with_winston_options(WinstonOptions {
        minimum: Some(Level::Warn),
        transports: Some(vec![
            Transport {
                destination: inherited.clone(),
                minimum: None,
            },
            Transport {
                destination: overridden.clone(),
                minimum: Some(Level::Debug),
            },
            Transport {
                destination: muted_transport.clone(),
                minimum: Some(Level::Silent),
            },
        ]),
        ..WinstonOptions::default()
    });
    for level in [
        Level::Trace,
        Level::Debug,
        Level::Info,
        Level::Warn,
        Level::Error,
    ] {
        mixed.emit(Entry {
            level,
            message: "event",
            fields: &Map::new(),
        });
    }
    assert_eq!(inherited.records.lock().unwrap().len(), 2);
    assert_eq!(overridden.records.lock().unwrap().len(), 4);
    assert!(muted_transport.records.lock().unwrap().is_empty());

    let silent_sink = Arc::new(Capture::default());
    let silent = StructuredLogger::with_winston_options(WinstonOptions {
        minimum: Some(Level::Silent),
        transports: Some(vec![Transport {
            destination: silent_sink.clone(),
            minimum: Some(Level::Trace),
        }]),
        ..WinstonOptions::default()
    });
    silent.emit(Entry {
        level: Level::Error,
        message: "muted",
        fields: &Map::new(),
    });
    assert!(silent_sink.records.lock().unwrap().is_empty());

    let empty = StructuredLogger::with_winston_options(WinstonOptions {
        transports: Some(Vec::new()),
        ..WinstonOptions::default()
    });
    assert!(
        empty
            .try_emit(Entry {
                level: Level::Error,
                message: "dropped",
                fields: &Map::new(),
            })
            .is_ok()
    );

    // WinstonFile validation bounds.
    let dir = tempfile::tempdir().unwrap();
    assert!(
        WinstonFile::tailable(dir.path().join("a.log"), NonZeroU64::new(8).unwrap(), 1).is_err()
    );
    assert!(
        WinstonFile::tailable(dir.path().join("a.log"), NonZeroU64::new(8).unwrap(), 1001).is_err()
    );
}

fn level_name_for_test(level: Level) -> &'static str {
    match level {
        Level::Trace => "trace",
        Level::Debug => "debug",
        Level::Info => "info",
        Level::Warn => "warn",
        Level::Error => "error",
        Level::Silent => "silent",
    }
}

#[tokio::test]
async fn winston_http_delivers_single_and_batched_records_with_headers_and_recovers() {
    let single_received = Arc::new(Mutex::new(Vec::<(Option<String>, Value)>::new()));
    let batch_capture = Arc::new(BatchCapture::default());

    let s_state = single_received.clone();
    let b_state = batch_capture.clone();
    let app = Router::new()
        .route(
            "/single",
            post(
                move |headers: HeaderMap, Json(mut record): Json<Map<String, Value>>| {
                    let store = s_state.clone();
                    async move {
                        assert_eq!(headers["content-type"], "application/json");
                        assert_eq!(headers["authorization"], "Bearer rust-winston-fixture");
                        let api_key = headers
                            .get("x-api-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        assert!(record.remove("timestamp").unwrap().is_string());
                        let fail = record["message"] == "rust-refused";
                        store.lock().unwrap().push((api_key, Value::Object(record)));
                        if fail {
                            StatusCode::SERVICE_UNAVAILABLE
                        } else {
                            StatusCode::OK
                        }
                    }
                },
            ),
        )
        .route("/batch", post(record_remote_batch).with_state(b_state));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    // Configuration validation: insecure remote http, batch size > 64, zero interval.
    assert!(WinstonHttp::new("http://example.test/logs", WinstonHttpOptions::default()).is_err());
    assert!(
        WinstonHttp::new(
            &format!("http://{addr}/single"),
            WinstonHttpOptions {
                batch: Some(WinstonHttpBatch {
                    max_records: NonZeroUsize::new(65).unwrap(),
                    interval: Duration::from_secs(1),
                }),
                ..WinstonHttpOptions::default()
            }
        )
        .is_err()
    );
    assert!(
        WinstonHttp::new(
            &format!("http://{addr}/single"),
            WinstonHttpOptions {
                batch: Some(WinstonHttpBatch {
                    max_records: NonZeroUsize::new(2).unwrap(),
                    interval: Duration::ZERO,
                }),
                ..WinstonHttpOptions::default()
            }
        )
        .is_err()
    );

    // Single-record delivery with custom headers, non-JSON/oversized validation, and 503 recovery.
    let single_transport = Arc::new(
        WinstonHttp::new(
            &format!("http://{addr}/single"),
            WinstonHttpOptions {
                authorization: Some(SecretValue::new("Bearer rust-winston-fixture")),
                headers: vec![("X-API-Key".to_owned(), SecretValue::new("rust-custom-key"))],
                ..WinstonHttpOptions::default()
            },
        )
        .unwrap(),
    );
    assert_eq!(
        single_transport
            .write_line(Level::Info, "not-json")
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(
        single_transport
            .write_line(
                Level::Info,
                &format!("{{\"m\":\"{}\"}}", "x".repeat(70_000))
            )
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    let logger = StructuredLogger::with_winston_options(WinstonOptions {
        transports: Some(vec![Transport {
            destination: single_transport.clone(),
            minimum: None,
        }]),
        ..WinstonOptions::default()
    });
    let fields = object(json!({"env": "test", "secret": "synthetic-secret"}));
    logger.emit(Entry {
        level: Level::Info,
        message: "rust-delivered",
        fields: &fields,
    });
    assert!(
        single_transport
            .flush(Duration::from_secs(3))
            .await
            .unwrap()
    );
    logger.emit(Entry {
        level: Level::Error,
        message: "rust-refused",
        fields: &fields,
    });
    assert!(
        !single_transport
            .flush(Duration::from_secs(3))
            .await
            .unwrap()
    );
    logger.emit(Entry {
        level: Level::Warn,
        message: "rust-recovered",
        fields: &fields,
    });
    assert!(
        single_transport
            .flush(Duration::from_secs(3))
            .await
            .unwrap()
    );
    {
        let received = single_received.lock().unwrap();
        assert_eq!(received.len(), 3);
        assert_eq!(received[0].0.as_deref(), Some("rust-custom-key"));
        assert_eq!(received[0].1["secret"], "[redacted]");
        assert_eq!(received[0].1["message"], "rust-delivered");
        assert_eq!(received[2].1["message"], "rust-recovered");
    }

    // Batched delivery: size trigger + timer trigger + explicit flush.
    let batch_transport = Arc::new(
        WinstonHttp::new(
            &format!("http://{addr}/batch"),
            WinstonHttpOptions {
                authorization: Some(SecretValue::new("Bearer rust-winston-fixture")),
                batch: Some(WinstonHttpBatch {
                    max_records: NonZeroUsize::new(2).unwrap(),
                    interval: Duration::from_secs(10),
                }),
                ..WinstonHttpOptions::default()
            },
        )
        .unwrap(),
    );
    let batch_logger = StructuredLogger::with_winston_options(WinstonOptions {
        transports: Some(vec![Transport {
            destination: batch_transport.clone(),
            minimum: None,
        }]),
        ..WinstonOptions::default()
    });
    batch_logger.emit(Entry {
        level: Level::Info,
        message: "b1",
        fields: &Map::new(),
    });
    batch_logger.emit(Entry {
        level: Level::Warn,
        message: "b2",
        fields: &Map::new(),
    });
    let first_batch = batch_capture.take_after_arrival().await;
    assert_eq!(first_batch.len(), 1);
    assert_eq!(first_batch[0].len(), 2);

    batch_logger.emit(Entry {
        level: Level::Info,
        message: "b3-flushed",
        fields: &Map::new(),
    });
    assert!(batch_transport.flush(Duration::from_secs(3)).await.unwrap());
    let flushed_batch = batch_capture.take_after_arrival().await;
    assert_eq!(flushed_batch[0][0]["message"], "b3-flushed");

    let timed_transport = Arc::new(
        WinstonHttp::new(
            &format!("http://{addr}/batch"),
            WinstonHttpOptions {
                authorization: Some(SecretValue::new("Bearer rust-winston-fixture")),
                batch: Some(WinstonHttpBatch {
                    max_records: NonZeroUsize::new(10).unwrap(),
                    interval: Duration::from_millis(30),
                }),
                ..WinstonHttpOptions::default()
            },
        )
        .unwrap(),
    );
    let timed_logger = StructuredLogger::with_winston_options(WinstonOptions {
        transports: Some(vec![Transport {
            destination: timed_transport,
            minimum: None,
        }]),
        ..WinstonOptions::default()
    });
    timed_logger.emit(Entry {
        level: Level::Info,
        message: "b4-timed",
        fields: &Map::new(),
    });
    let timed_batch = batch_capture.take_after_arrival().await;
    assert_eq!(timed_batch[0][0]["message"], "b4-timed");

    server.abort();
}
