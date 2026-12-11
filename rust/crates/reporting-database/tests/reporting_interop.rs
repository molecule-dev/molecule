use std::{path::Path, sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use molecule_api::{
    database::Database,
    reporting::{ExportFormat, ReportError, ReportingProvider, ScheduledReport},
    secrets::SecretValue,
};
use molecule_api_reporting_database::{
    DatabaseReporting, Delivery, Dialect, DueOptions, Options, ReportDelivery, query,
};
use molecule_api_sqlx::{FailureReporter, Postgres};
use serde_json::json;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published Node reporting provider"]
async fn postgres_reporting_schedules_are_interoperable_with_the_published_provider() {
    let endpoint = SecretValue::new(
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure isolated PostgreSQL"),
    );
    assert!(
        endpoint
            .expose()
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-")),
        "reporting fixture requires a rust-prefixed database"
    );
    let modules = std::env::var_os("MOLECULE_TEST_REPORTING_JS_MODULES")
        .expect("install the pinned Node reporting provider");
    let database = Arc::new(
        Postgres::open(endpoint.expose(), FailureReporter::default())
            .await
            .unwrap(),
    );
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust-reporting-{}", &nonce[..16]);
    let schedules = format!("{}schedules", query::sanitize_identifier(&prefix));
    let table = format!("{}_sales", query::sanitize_identifier(&prefix));
    let outcome = tokio::spawn({
        let database = database.clone();
        let schedules = schedules.clone();
        let table = table.clone();
        async move { exercise(database, &endpoint, &modules, &prefix, &schedules, &table).await }
    })
    .await;
    for owned in [table, schedules] {
        database
            .query(&format!("DROP TABLE IF EXISTS \"{owned}\""), &[])
            .await
            .unwrap();
    }
    outcome.unwrap();
}

async fn exercise(
    database: Arc<Postgres>,
    endpoint: &SecretValue,
    modules: &std::ffi::OsStr,
    prefix: &str,
    schedules: &str,
    table: &str,
) {
    database
        .query(
            &format!(
                "CREATE TABLE \"{schedules}\" (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, query JSONB NOT NULL,
                    format TEXT NOT NULL, schedule TEXT NOT NULL, recipients JSONB,
                    created_at TIMESTAMPTZ, last_run_at TIMESTAMPTZ
                )"
            ),
            &[],
        )
        .await
        .unwrap();
    database
        .query(&format!("CREATE TABLE \"{table}\" (units INTEGER)"), &[])
        .await
        .unwrap();
    database
        .query(&format!("INSERT INTO \"{table}\" VALUES (1), (2)"), &[])
        .await
        .unwrap();
    let provider = DatabaseReporting::open(
        database,
        Dialect::Postgres,
        Options {
            table_prefix: prefix.into(),
            ..Options::default()
        },
    )
    .await
    .unwrap();
    let report: ScheduledReport = serde_json::from_value(json!({
        "name": "rust-native-report",
        "query": {"table": table, "measures": [{"field":"*","function":"count","alias":"orders"}]},
        "format": "csv", "schedule": "30 9 * * 1", "recipients": ["rust-reporting@example.test"]
    }))
    .unwrap();
    let native = provider.schedule(report).await.unwrap();
    let published: Uuid = reference(endpoint, modules, prefix, &["create", &native.to_string()])
        .await
        .parse()
        .unwrap();
    let before = provider.list_schedules().await.unwrap();
    assert_eq!(before.len(), 2);
    let now = "2026-01-05T09:30:00Z".parse::<DateTime<Utc>>().unwrap();
    assert_eq!(before[0].id, native);
    assert_eq!(before[0].last_run_at, Some(now));
    assert_eq!(before[1].id, published);
    assert!(before[1].created_at.is_some());
    assert_eq!(before[1].last_run_at, None);
    let outcome = provider
        .run_due(&CheckDelivery(published), DueOptions { now, due: None })
        .await
        .unwrap();
    assert_eq!(outcome.delivered, vec![published]);
    assert_eq!(outcome.skipped, vec![native]);
    assert!(outcome.failed.is_empty());
    reference(
        endpoint,
        modules,
        prefix,
        &["observe", &native.to_string(), &published.to_string()],
    )
    .await;
    provider.cancel_schedule(published).await.unwrap();
    assert!(provider.list_schedules().await.unwrap().is_empty());
}

async fn reference(
    endpoint: &SecretValue,
    modules: &std::ffi::OsStr,
    prefix: &str,
    command: &[&str],
) -> String {
    let outcome = tokio::time::timeout(
        Duration::from_secs(25),
        tokio::process::Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("MOLECULE_TEST_POSTGRESQL_URL", endpoint.expose())
            .kill_on_drop(true)
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/reporting-reference.mjs"))
            .arg(modules)
            .arg(command[0])
            .arg(prefix)
            .args(&command[1..])
            .output(),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(
        outcome.status.success(),
        "published reporting fixture failed"
    );
    String::from_utf8(outcome.stdout).unwrap()
}

struct CheckDelivery(Uuid);

#[async_trait]
impl Delivery for CheckDelivery {
    async fn deliver(&self, report: ReportDelivery) -> Result<(), ReportError> {
        assert_eq!(report.schedule.id, self.0);
        assert_eq!(report.schedule.report.name, "rust-published-report");
        assert_eq!(report.recipients, ["rust-reporting@example.test"]);
        assert_eq!(report.format, ExportFormat::Csv);
        assert_eq!(report.data, b"orders\n2");
        Ok(())
    }
}
