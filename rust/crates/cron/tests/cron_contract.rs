use std::{
    num::NonZeroU64,
    path::Path,
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use chrono::{DateTime, Datelike, TimeDelta, Timelike, Utc};
use molecule_api::{
    bond::Registry,
    cron::{self, CRON, CronError, CronProvider, Handler, Job, Options, Status},
    logger::{Entry, Logger},
};
use molecule_api_cron_tokio::TokioCron;
use serde_json::{Value, json};
use tokio::{
    sync::Notify,
    time::{sleep, timeout},
};
use uuid::Uuid;

const DEADLINE: Duration = Duration::from_secs(5);

#[derive(Default)]
struct TestLogger(Mutex<Vec<String>>);

impl Logger for TestLogger {
    fn emit(&self, entry: Entry<'_>) {
        self.0.lock().expect("logs").push(entry.message.to_owned());
    }
}

fn noop() -> Handler {
    Arc::new(|| Box::pin(async { Ok(()) }))
}

#[tokio::test]
async fn live_cron_tick_recovers_and_honors_pause_resume_and_cancel() {
    let calls = Arc::new(AtomicUsize::new(0));
    let tick = Arc::new(Notify::new());
    let logger = Arc::new(TestLogger::default());
    let provider = TokioCron::new("UTC", logger.clone()).expect("UTC cron");
    let handler: Handler = Arc::new({
        let calls = calls.clone();
        let tick = tick.clone();
        move || {
            let previous = calls.fetch_add(1, Ordering::SeqCst);
            tick.notify_one();
            Box::pin(async move {
                if previous == 0 {
                    return Err("rust-credential-like-fixture".to_owned());
                }
                Ok(())
            })
        }
    });
    let id = provider
        .schedule(
            "rust-every-second",
            "* * * * * *",
            handler,
            Options::default(),
        )
        .await
        .expect("scheduled");
    assert!(provider.list().await[0].next_run.is_some());
    timeout(DEADLINE, async {
        while calls.load(Ordering::SeqCst) < 2 {
            tick.notified().await;
        }
    })
    .await
    .expect("a later live tick followed the failure");
    let job = provider.list().await.remove(0);
    assert_eq!(job.status, Status::Active);
    assert!(job.last_run.is_some());
    assert_eq!(
        logger.0.lock().expect("logs").as_slice(),
        ["Cron job handler failed. The job stays scheduled for its next tick."]
    );
    provider.pause(id).await.expect("pause");
    let job = provider.list().await.remove(0);
    assert_eq!(job.status, Status::Paused);
    assert!(job.next_run.is_none());
    provider.resume(id).await.expect("resume");
    assert!(provider.list().await[0].next_run.is_some());
    provider.cancel(id).await.expect("cancel");
    assert!(provider.list().await.is_empty());
    assert_eq!(provider.pause(id).await, Err(CronError::JobNotFound(id)));
}

#[tokio::test]
async fn manual_cron_run_and_init_share_a_concurrent_execution_cap() {
    let registry = Registry::default();
    assert!(cron::require(&registry).is_err());
    registry.bond(CRON, Arc::new(TokioCron::default()));
    let provider = cron::require(&registry).expect("bonded cron");
    let calls = Arc::new(AtomicUsize::new(0));
    let handler: Handler = Arc::new({
        let calls = calls.clone();
        move || {
            calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(()) })
        }
    });
    let id = provider
        .schedule(
            "rust-capped",
            "0 0 29 FEB *",
            handler,
            Options {
                run_on_init: true,
                max_runs: NonZeroU64::new(3),
                ..Options::default()
            },
        )
        .await
        .expect("capped schedule");
    assert_eq!(provider.list().await[0].run_count, 1);
    provider.pause(id).await.expect("pause");
    let results = futures_util::future::join_all((0..8).map(|_| provider.run_now(id))).await;
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 2);
    assert!(
        results
            .iter()
            .all(|result| matches!(result, Ok(()) | Err(CronError::ExecutionLimit)))
    );
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(provider.list().await[0].status, Status::Completed);
    assert!(provider.list().await[0].next_run.is_none());
    provider.pause(id).await.expect("pause completed job");
    assert_eq!(provider.list().await[0].status, Status::Paused);
    assert_eq!(provider.run_now(id).await, Err(CronError::ExecutionLimit));
    provider.resume(id).await.expect("resume completed job");
    assert_eq!(provider.list().await[0].status, Status::Completed);
    provider.close().await;
    assert!(provider.list().await.is_empty());
}

#[tokio::test]
#[ignore = "requires installing the exact published node-cron provider"]
async fn cron_matches_published_provider_for_timezones_and_lifecycle() {
    let module = std::env::var_os("MOLECULE_TEST_NODE_CRON_JS_MODULE")
        .expect("set MOLECULE_TEST_NODE_CRON_JS_MODULE to the pinned package");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/cron-reference.mjs");
    let reference = Command::new("node")
        .arg(fixture)
        .arg(module)
        .output()
        .unwrap();
    assert!(
        reference.status.success(),
        "published node-cron fixture failed"
    );
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();
    let provider = TokioCron::new("America/New_York", Arc::new(TestLogger::default())).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let handler: Handler = Arc::new({
        let calls = calls.clone();
        move || {
            let count = calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                if count == 1 {
                    return Err("rust-synthetic-handler-error".into());
                }
                Ok(())
            })
        }
    });
    let id = provider
        .schedule(
            "rust-yearly",
            "0 0 1 JAN *",
            handler,
            Options {
                run_on_init: true,
                max_runs: NonZeroU64::new(2),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    let snapshot = |job: Job| {
        json!({
            "status": job.status,
            "cron": job.cron,
            "name": job.name,
            "runCount": job.run_count,
            "hasLastRun": job.last_run.is_some(),
            "nextRun": job.next_run.map(|time| time.format("%m-%dT%H:%M:%S%.3fZ").to_string()),
        })
    };
    let initialized = snapshot(provider.list().await.remove(0));
    let handler_result = provider.run_now(id).await;
    let completed = snapshot(provider.list().await.remove(0));
    provider.pause(id).await.unwrap();
    let paused = snapshot(provider.list().await.remove(0));
    let capped = provider.run_now(id).await;
    provider.resume(id).await.unwrap();
    let resumed = snapshot(provider.list().await.remove(0));
    provider.cancel(id).await.unwrap();
    let missing = provider.pause(id).await;
    let invalid = provider
        .schedule("rust-invalid", "invalid", noop(), Options::default())
        .await;
    let expired_id = provider
        .schedule(
            "rust-expired",
            "0 0 1 JAN *",
            noop(),
            Options {
                run_on_init: true,
                end_date: Some("2020-01-01T00:00:00Z".parse().unwrap()),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    let expired = snapshot(provider.list().await.remove(0));
    assert_eq!(expired["status"], "completed");
    assert_eq!(expired["runCount"], 0);
    provider.cancel(expired_id).await.unwrap();
    let mut zones = Vec::new();
    for zone in [
        "america/new_york",
        "US/Eastern",
        "zulu",
        "+05",
        "+0500",
        "+05:30",
        "-03:30",
    ] {
        let id = provider
            .schedule(
                "rust-zone",
                "0 0 1 JAN *",
                noop(),
                Options {
                    timezone: Some(zone.to_owned()),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
        zones.push(
            provider.list().await[0]
                .next_run
                .map(|time| time.format("%m-%dT%H:%M:%S%.3fZ").to_string()),
        );
        provider.cancel(id).await.unwrap();
    }
    let mut invalid_zones = Vec::new();
    for zone in ["+0", "+2400", "+05:60", "+05:", "UTC+05:00", " utc "] {
        let scheduled = provider
            .schedule(
                "rust-zone",
                "0 0 1 JAN *",
                noop(),
                Options {
                    timezone: Some(zone.to_owned()),
                    ..Options::default()
                },
            )
            .await;
        invalid_zones.push(scheduled == Err(CronError::InvalidTimezone));
    }
    let mut nicknames = Vec::new();
    for expression in [
        "@yearly",
        "@annually",
        "@monthly",
        "@weekly",
        "@daily",
        "@midnight",
        "@hourly",
        " @DAILY ",
    ] {
        let id = provider
            .schedule(
                "rust-nickname",
                expression,
                noop(),
                Options {
                    timezone: Some("UTC".to_owned()),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
        let job = provider.list().await.remove(0);
        let next = job.next_run.unwrap();
        let mut value =
            json!({"expression": job.cron, "minute": next.minute(), "second": next.second()});
        if expression != "@hourly" {
            value["hour"] = json!(next.hour());
        }
        if expression == "@weekly" {
            value["weekday"] = json!(next.weekday().num_days_from_sunday());
        }
        if matches!(expression, "@monthly" | "@annually" | "@yearly") {
            value["day"] = json!(next.day());
        }
        if matches!(expression, "@annually" | "@yearly") {
            value["month"] = json!(next.month());
        }
        nicknames.push(value);
        provider.cancel(id).await.unwrap();
    }
    let mut invalid_nicknames = Vec::new();
    for expression in ["@reboot", "@biweekly", "@daily *"] {
        invalid_nicknames.push(
            provider
                .schedule("rust-nickname", expression, noop(), Options::default())
                .await
                == Err(CronError::InvalidExpression),
        );
    }
    type CalendarField = fn(DateTime<Utc>) -> u32;
    let ranges: [(&str, CalendarField, &[u32]); 8] = [
        ("59-1/2 * * * * *", |date| date.second(), &[59, 1]),
        ("55-5/5 * * * *", |date| date.minute(), &[55, 0, 5]),
        ("0 22-2/2 * * *", |date| date.hour(), &[22, 0, 2]),
        ("0 0 29-3/2 * *", |date| date.day(), &[29, 31, 2]),
        ("0 0 1 DEC-FEB *", |date| date.month(), &[12, 1, 2]),
        ("0 0 1 NOVEMBER-FEBRUARY/2 *", |date| date.month(), &[11, 1]),
        (
            "0 0 * * FRI-MON/2",
            |date| date.weekday().num_days_from_sunday(),
            &[5, 0],
        ),
        (
            "0 0 * * 6-7",
            |date| date.weekday().num_days_from_sunday(),
            &[6, 0],
        ),
    ];
    let mut wrapped_ranges = Vec::new();
    for (expression, read, allowed) in ranges {
        let id = provider
            .schedule(
                "rust-wrapped-range",
                expression,
                noop(),
                Options {
                    timezone: Some("UTC".to_owned()),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
        let job = provider.list().await.remove(0);
        let next = read(job.next_run.unwrap());
        assert!(
            allowed.contains(&next),
            "next occurrence for {expression} selected {next}"
        );
        wrapped_ranges.push(json!({"expression": job.cron}));
        provider.cancel(id).await.unwrap();
    }
    let remaining = provider.list().await.len();
    provider.close().await;
    let host_timezone_provider = TokioCron::default();
    host_timezone_provider
        .schedule("rust-host-zone", "0 0 1 JAN *", noop(), Options::default())
        .await
        .unwrap();
    let host_timezone_next = host_timezone_provider.list().await[0]
        .next_run
        .map(|time| time.format("%m-%dT%H:%M:%S%.3fZ").to_string());
    host_timezone_provider.close().await;
    assert_eq!(
        json!({
            "initialized": initialized,
            "handlerFailed": handler_result == Err(CronError::HandlerFailed),
            "completed": completed,
            "paused": paused,
            "capped": capped == Err(CronError::ExecutionLimit),
            "resumed": resumed,
            "missing": missing == Err(CronError::JobNotFound(id)),
            "invalid": invalid == Err(CronError::InvalidExpression),
            "expired": expired,
            "zones": zones,
            "invalidZones": invalid_zones,
            "nicknames": nicknames,
            "invalidNicknames": invalid_nicknames,
            "wrappedRanges": wrapped_ranges,
            "hostTimezoneNext": host_timezone_next,
            "remaining": remaining,
            "calls": calls.load(Ordering::SeqCst),
        }),
        reference
    );
}

#[tokio::test]
async fn overlapping_natural_ticks_are_skipped_when_requested() {
    let provider = TokioCron::default();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let handler: Handler = Arc::new({
        let started = started.clone();
        let release = release.clone();
        move || {
            started.notify_one();
            let release = release.clone();
            Box::pin(async move {
                release.notified().await;
                Ok(())
            })
        }
    });
    provider
        .schedule(
            "rust-no-overlap",
            "* * * * * *",
            handler,
            Options {
                no_overlap: true,
                ..Options::default()
            },
        )
        .await
        .expect("schedule");
    timeout(DEADLINE, started.notified())
        .await
        .expect("first natural run");
    sleep(Duration::from_millis(1200)).await;
    assert_eq!(provider.list().await[0].run_count, 1);
    release.notify_one();
    timeout(DEADLINE, started.notified())
        .await
        .expect("natural run after release");
    assert_eq!(provider.list().await[0].run_count, 2);
    provider.close().await;
}

#[tokio::test]
async fn cron_validates_expressions_timezones_and_date_windows() {
    let provider = TokioCron::default();
    assert_eq!(
        provider
            .schedule("rust-typo", "every day at 3am", noop(), Options::default())
            .await,
        Err(CronError::InvalidExpression)
    );
    assert_eq!(
        provider.run_now(Uuid::nil()).await,
        Err(CronError::JobNotFound(Uuid::nil()))
    );
    assert_eq!(
        provider
            .schedule(
                "rust-zone",
                "0 3 * * *",
                noop(),
                Options {
                    timezone: Some("rust/invalid".into()),
                    ..Options::default()
                }
            )
            .await,
        Err(CronError::InvalidTimezone)
    );
    let now = Utc::now();
    assert_eq!(
        provider
            .schedule(
                "rust-window",
                "0 3 * * *",
                noop(),
                Options {
                    start_date: Some(now),
                    end_date: Some(now - TimeDelta::days(1)),
                    ..Options::default()
                }
            )
            .await,
        Err(CronError::InvalidWindow)
    );
    let start = "2030-03-12T00:00:00.500Z".parse().expect("fixture start");
    provider
        .schedule(
            "rust-ny",
            "0 8 * * *",
            noop(),
            Options {
                timezone: Some("America/New_York".into()),
                start_date: Some(start),
                ..Options::default()
            },
        )
        .await
        .expect("valid timezone");
    assert_eq!(
        provider.list().await[0].next_run,
        Some("2030-03-12T12:00:00Z".parse().expect("DST fixture"))
    );
    provider
        .schedule(
            "rust-window-seconds",
            "* * * * * *",
            noop(),
            Options {
                start_date: Some(start),
                ..Options::default()
            },
        )
        .await
        .expect("fractional start");
    assert_eq!(
        provider.list().await[1].next_run,
        Some("2030-03-12T00:00:01Z".parse().expect("first full second"))
    );
    provider.close().await;
}

#[tokio::test]
async fn cron_application_facade_controls_a_live_job_and_preserves_the_wire_shape() {
    use molecule_api::{
        bond::{Configure, MissingBond},
        cron::{Config, CronClient, CronClientError},
        i18n::{I18N, TranslateOptions, Translator, Values},
    };
    use std::error::Error as _;

    struct Localized;
    impl Translator for Localized {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-{key}")
        }
    }

    let registry = Registry::default();
    let client = CronClient::new(&registry);
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["cron"]);
    let missing = client.list().await.unwrap_err();
    assert_eq!(
        missing.to_string(),
        "Cron provider not configured. Bond one first using bond('cron', provider)."
    );
    assert_eq!(
        missing
            .source()
            .unwrap()
            .downcast_ref::<MissingBond>()
            .unwrap()
            .category,
        "cron"
    );
    assert!(client.close().await.is_err());
    assert!(!client.has_provider());
    registry.bond(I18N, Arc::new(Localized));
    assert_eq!(
        client.list().await.unwrap_err().to_string(),
        "rust-cron.error.noProvider"
    );

    let config: Config = serde_json::from_value(serde_json::json!({"timezone":"UTC"})).unwrap();
    let scheduler: Arc<dyn CronProvider> = Arc::new(
        TokioCron::new(
            config.timezone.as_deref().unwrap(),
            Arc::new(TestLogger::default()),
        )
        .unwrap(),
    );
    client.set_provider(scheduler.clone()).unwrap();
    assert!(client.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &scheduler));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let replacement = Arc::new(TokioCron::new("UTC", Arc::new(TestLogger::default())).unwrap());
    assert_eq!(
        client.set_provider(replacement).unwrap_err().category,
        "cron"
    );

    let serialized = serde_json::json!({
        "timezone":"UTC", "runOnInit":false, "maxRuns":2, "startDate":"2026-04-01",
        "endDate":"2026-12-31T23:59:59.123Z", "noOverlap":true,
    });
    let options: Options = serde_json::from_value(serialized).unwrap();
    assert_eq!(
        serde_json::to_value(options).unwrap(),
        serde_json::json!({
            "timezone":"UTC", "maxRuns":2, "startDate":"2026-04-01T00:00:00.000Z",
            "endDate":"2026-12-31T23:59:59.123Z", "noOverlap":true,
        })
    );
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let handler: Handler = Arc::new(move || {
        counter.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    });
    let schedule = "0 0 * * *";
    let id = client
        .schedule(
            "rust-core-job",
            schedule,
            handler,
            Options {
                start_date: Some(Utc::now() + TimeDelta::days(1)),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    client.pause(id).await.unwrap();
    let active = client.list().await.unwrap().remove(0);
    assert_eq!(active.status, Status::Paused);
    let wire = serde_json::to_value(active).unwrap();
    assert_eq!(wire["id"], id.to_string());
    assert_eq!(wire["name"], "rust-core-job");
    assert_eq!(wire["cron"], schedule);
    assert_eq!(wire["runCount"], 0);
    assert!(wire.get("lastRun").is_none());
    client.resume(id).await.unwrap();
    client.run_now(id).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let after = client.list().await.unwrap().remove(0);
    assert_eq!(after.run_count, 1);
    assert!(after.last_run.is_some());
    client.cancel(id).await.unwrap();
    assert!(
        matches!(client.run_now(id).await, Err(CronClientError::Provider(CronError::JobNotFound(found))) if found == id)
    );
    client.close().await.unwrap();
    assert!(client.list().await.unwrap().is_empty());
}

#[tokio::test]
async fn cron_supports_nicknames_wrapped_ranges_timezones_and_failure_limits() {
    let logger = Arc::new(TestLogger::default());
    let provider = TokioCron::new("America/New_York", logger.clone()).unwrap();

    // Final manual run enforces max_runs even when the handler fails.
    let failing_calls = Arc::new(AtomicUsize::new(0));
    let failing_handler: Handler = Arc::new({
        let failing_calls = failing_calls.clone();
        move || {
            failing_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("fixture failure".to_owned()) })
        }
    });
    let limited_id = provider
        .schedule(
            "limited",
            "0 3 * * *",
            failing_handler,
            Options {
                max_runs: NonZeroU64::new(1),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        provider.run_now(limited_id).await,
        Err(CronError::HandlerFailed)
    );
    assert_eq!(
        provider.run_now(limited_id).await,
        Err(CronError::ExecutionLimit)
    );
    provider.resume(limited_id).await.unwrap();
    let limited = provider.list().await.remove(0);
    assert_eq!(limited.status, Status::Completed);
    assert_eq!(limited.run_count, 1);
    assert_eq!(failing_calls.load(Ordering::SeqCst), 1);
    provider.cancel(limited_id).await.unwrap();

    // Past end_date with run_on_init completes immediately with zero runs.
    let expired_id = provider
        .schedule(
            "expired",
            "0 0 1 JAN *",
            noop(),
            Options {
                run_on_init: true,
                end_date: Some("2020-01-01T00:00:00Z".parse().unwrap()),
                ..Options::default()
            },
        )
        .await
        .unwrap();
    let expired = provider.list().await.remove(0);
    assert_eq!(expired.status, Status::Completed);
    assert_eq!(expired.run_count, 0);
    provider.cancel(expired_id).await.unwrap();

    // Nicknames and wrapped ranges (case-insensitive names, 6-field seconds, weekday 7=Sunday).
    for (expr, expected_hour, expected_day) in [
        ("@yearly", Some(0), Some(1)),
        ("@annually", Some(0), Some(1)),
        ("@monthly", Some(0), Some(1)),
        ("@weekly", Some(0), None),
        ("@daily", Some(0), None),
        ("@midnight", Some(0), None),
        ("@hourly", None, None),
        (" @DAILY ", Some(0), None),
    ] {
        let id = provider
            .schedule(
                "nickname",
                expr,
                noop(),
                Options {
                    timezone: Some("UTC".into()),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
        let next = provider.list().await.remove(0).next_run.unwrap();
        assert_eq!(next.minute(), 0);
        assert_eq!(next.second(), 0);
        if let Some(hour) = expected_hour {
            assert_eq!(next.hour(), hour);
        }
        if let Some(day) = expected_day {
            assert_eq!(next.day(), day);
        }
        provider.cancel(id).await.unwrap();
    }
    for bad_nickname in ["@reboot", "@biweekly", "@daily *"] {
        assert_eq!(
            provider
                .schedule("bad-nick", bad_nickname, noop(), Options::default())
                .await,
            Err(CronError::InvalidExpression)
        );
    }

    type CalendarField = fn(DateTime<Utc>) -> u32;
    let wrapped: [(&str, CalendarField, &[u32]); 8] = [
        ("59-1/2 * * * * *", |d| d.second(), &[59, 1]),
        ("55-5/5 * * * *", |d| d.minute(), &[55, 0, 5]),
        ("0 22-2/2 * * *", |d| d.hour(), &[22, 0, 2]),
        ("0 0 29-3/2 * *", |d| d.day(), &[29, 31, 2]),
        ("0 0 1 DEC-FEB *", |d| d.month(), &[12, 1, 2]),
        ("0 0 1 NOVEMBER-FEBRUARY/2 *", |d| d.month(), &[11, 1]),
        (
            "0 0 * * FRI-MON/2",
            |d| d.weekday().num_days_from_sunday(),
            &[5, 0],
        ),
        (
            "0 0 * * 6-7",
            |d| d.weekday().num_days_from_sunday(),
            &[6, 0],
        ),
    ];
    for (expr, read, allowed) in wrapped {
        let id = provider
            .schedule(
                "wrapped",
                expr,
                noop(),
                Options {
                    timezone: Some("UTC".into()),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
        let next = read(provider.list().await.remove(0).next_run.unwrap());
        assert!(allowed.contains(&next), "{expr} produced {next}");
        provider.cancel(id).await.unwrap();
    }

    // Valid & invalid IANA and numeric offset timezones, blank names, and >256-char expressions.
    for zone in [
        "america/new_york",
        "US/Eastern",
        "zulu",
        "+05",
        "+0500",
        "+05:30",
        "-03:30",
    ] {
        let id = provider
            .schedule(
                "zone-ok",
                "0 0 1 JAN *",
                noop(),
                Options {
                    timezone: Some(zone.into()),
                    ..Options::default()
                },
            )
            .await
            .unwrap();
        assert!(provider.list().await[0].next_run.is_some());
        provider.cancel(id).await.unwrap();
    }
    for bad_zone in ["+0", "+2400", "+05:60", "+05:", "UTC+05:00", " utc "] {
        assert_eq!(
            provider
                .schedule(
                    "zone-bad",
                    "0 0 1 JAN *",
                    noop(),
                    Options {
                        timezone: Some(bad_zone.into()),
                        ..Options::default()
                    }
                )
                .await,
            Err(CronError::InvalidTimezone)
        );
    }
    assert_eq!(
        provider
            .schedule("   ", "* * * * *", noop(), Options::default())
            .await,
        Err(CronError::InvalidName)
    );
    assert_eq!(
        provider
            .schedule("long", &"* ".repeat(150), noop(), Options::default())
            .await,
        Err(CronError::InvalidExpression)
    );
    provider.close().await;
}
