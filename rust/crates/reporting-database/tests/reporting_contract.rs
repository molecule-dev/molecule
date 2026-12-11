use std::{
    num::NonZeroU32,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
    reporting::{
        AggregateQuery, ExportFormat, ReportError, ReportQuery, ReportingProvider, ScheduledReport,
        TimeSeriesQuery, get_provider, has_provider, set_provider,
    },
};
use molecule_api_reporting_database::{
    DatabaseReporting, Delivery, Dialect, DueOptions, Options, ReportDelivery, StoredSchedule,
    cron::Cron, cron_matches, is_schedule_due, parse_cron_field, query,
};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn sqlite_reporting_contract() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database, Dialect::Sqlite, "rust-reporting-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_reporting_contract() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated reporting database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    let nonce = Uuid::new_v4().simple().to_string();
    let prefix = format!("rust-reporting-{}", &nonce[..16]);
    let outcome = {
        let database = database.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(database, Dialect::Postgres, &prefix).await }).await
    };
    let name = query::sanitize_identifier(&prefix);
    for table in [format!("{name}schedules"), format!("{name}_sales")] {
        database
            .query(&format!("DROP TABLE IF EXISTS \"{table}\""), &[])
            .await
            .unwrap();
    }
    outcome.unwrap();
}

#[test]
fn reporting_cron_uses_utc_and_vixie_day_matching() {
    let cron = Cron::parse("*/15 8-10 13 1 7").unwrap();
    assert!(cron.matches(stamp("2026-01-04T09:30:00Z")));
    assert!(cron.matches(stamp("2026-01-13T10:45:00Z")));
    assert!(!cron.matches(stamp("2026-01-12T09:30:00Z")));
    assert!(!cron.matches(stamp("2026-01-13T10:46:00Z")));
    assert!(!cron.matches(stamp("2026-01-13T18:45:00Z")));
    assert!(
        Cron::parse("5/10 * * * *")
            .unwrap()
            .matches(stamp("2026-01-13T10:25:00Z"))
    );
    for invalid in [
        "",
        "* * * *",
        "*/0 * * * *",
        "60 * * * *",
        "5-- * * * *",
        "2, * * * *",
    ] {
        assert!(matches!(
            Cron::parse(invalid),
            Err(ReportError::InvalidSchedule)
        ));
    }
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let name = query::sanitize_identifier(prefix);
    let table = format!("{name}_sales");
    database.query(&format!("CREATE TABLE \"{table}\" (id UUID PRIMARY KEY, region TEXT NOT NULL, units INTEGER NOT NULL, placed TIMESTAMPTZ NOT NULL)"),&[]).await.unwrap();
    for (region, units, time) in [
        ("north", 2, "2026-01-05T10:00:00Z"),
        ("north", 3, "2026-01-05T11:00:00Z"),
        ("south", 4, "2026-01-06T11:00:00Z"),
        ("east", 6, "2026-01-12T12:00:00Z"),
        ("=2+3", 1, "2026-01-13T09:00:00Z"),
        ("-3.20", 1, "2026-01-13T10:00:00Z"),
        ("west <&> \"quotes\"", 7, "2026-01-13T11:00:00Z"),
    ] {
        database
            .query(
                &format!("INSERT INTO \"{table}\" VALUES ($1,$2,$3,$4)"),
                &[
                    Parameter::Uuid(Uuid::new_v4()),
                    Parameter::Text(region),
                    Parameter::Integer(units),
                    Parameter::Timestamp(stamp(time)),
                ],
            )
            .await
            .unwrap();
    }

    let named = Registry::default();
    assert!(!has_provider(&named));
    assert!(matches!(
        get_provider(&named),
        Err(ReportError::MissingProvider)
    ));
    let provider = Arc::new(
        DatabaseReporting::open(
            database,
            dialect,
            Options {
                table_prefix: prefix.to_owned(),
                max_rows: NonZeroU32::new(20).unwrap(),
            },
        )
        .await
        .unwrap(),
    );
    set_provider(&named, provider.clone());
    assert!(has_provider(&named));
    let api = get_provider(&named).unwrap();
    let aggregate = aggregate_contract(api.as_ref(), &table).await;
    time_series_contract(api.as_ref(), &table).await;
    scheduling_contract(provider.as_ref(), aggregate).await;
}

async fn aggregate_contract(provider: &dyn ReportingProvider, table: &str) -> AggregateQuery {
    let group:AggregateQuery=serde_json::from_value(json!({
        "table":table,
        "dimensions":["region"],
        "measures":[{"field":"units","function":"sum","alias":"sold"},{"field":"*","function":"count","alias":"orders"}],
        "filters":[
            {"field":"region","operator":"in","value":["north","south","east"]},
            {"field":"units","operator":"between","value":[2,6]},
        ],
        "having":[{"field":"sold","operator":"gte","value":4}],
        "orderBy":[{"field":"sold","direction":"desc"}],
        "limit":2,
    })).unwrap();
    let results = provider.aggregate(&group).await.unwrap();
    assert_eq!(results.total, 3);
    assert_eq!(results.rows.len(), 2);
    assert_eq!(results.rows[0]["region"], "east");
    assert_eq!(results.rows[0]["orders"], 1);
    assert_eq!(results.rows[1]["region"], "north");
    assert_eq!(results.rows[1]["sold"], 5);
    assert_eq!(results.rows[1]["orders"], 2);
    let mut empty = group.clone();
    empty.filters =
        serde_json::from_value(json!([{"field":"region","operator":"in","value":[] }])).unwrap();
    assert!(provider.aggregate(&empty).await.unwrap().rows.is_empty());
    let empty_count: AggregateQuery = serde_json::from_value(json!({
        "table":table,"measures":[{"field":"id","function":"countDistinct","alias":"uniqueId"}],
        "filters":[{"field":"region","operator":"eq","value":"absent"}],
    }))
    .unwrap();
    let count = provider.aggregate(&empty_count).await.unwrap();
    assert_eq!(count.rows[0]["uniqueId"], 0);
    assert_eq!(count.total, 0);
    let display: AggregateQuery = serde_json::from_value(json!({
        "table":table,"dimensions":["region"],
        "measures":[{"field":"*","function":"count","alias":"orders"}],
        "orderBy":[{"field":"region","direction":"asc"}],
    }))
    .unwrap();
    let display = ReportQuery::Aggregate(display);
    let csv =
        String::from_utf8(provider.export(&display, ExportFormat::Csv).await.unwrap()).unwrap();
    assert!(csv.starts_with("region,orders\n"));
    assert!(csv.contains("\n'=2+3,1"));
    assert!(csv.contains("\n-3.20,1"));
    let xml =
        String::from_utf8(provider.export(&display, ExportFormat::Xlsx).await.unwrap()).unwrap();
    assert!(xml.contains("west &lt;&amp;&gt; &quot;quotes&quot;"));
    assert!(xml.contains("<Data ss:Type=\"Number\">"));
    let json: Value =
        serde_json::from_slice(&provider.export(&display, ExportFormat::Json).await.unwrap())
            .unwrap();
    assert_eq!(json.as_array().unwrap().len(), 6);
    group
}

async fn time_series_contract(provider: &dyn ReportingProvider, table: &str) {
    let series:TimeSeriesQuery=serde_json::from_value(json!({
        "table":table,"dateField":"placed","interval":"week",
        "measures":[{"field":"units","function":"avg","alias":"mean"},{"field":"*","function":"count","alias":"count"}],
        "startDate":"2026-01-05T00:00:00Z","endDate":"2026-01-12T12:00:00Z",
    })).unwrap();
    let report = provider.time_series(&series).await.unwrap();
    assert_eq!(report.points.len(), 2);
    assert_eq!(report.points[0].date, "2026-01-05T00:00:00.000Z");
    assert_eq!(report.points[0].values["mean"], 3.0);
    assert_eq!(report.points[0].values["count"], 3.0);
    assert_eq!(report.points[1].date, "2026-01-12T00:00:00.000Z");
    assert_eq!(report.points[1].values["mean"], 6.0);
    let invalid = serde_json::from_value::<TimeSeriesQuery>(json!({
        "table":table, "dateField":"placed", "interval":"quarter", "measures":[],
    }));
    assert!(invalid.is_err());
}

async fn scheduling_contract(provider: &DatabaseReporting, query: AggregateQuery) {
    let report = ScheduledReport {
        name: "rust-weekly-figures".into(),
        query: ReportQuery::Aggregate(query),
        format: ExportFormat::Csv,
        schedule: "30 9 * * 1".into(),
        recipients: vec!["rust-fixture@example.test".into()],
    };
    let id = provider.schedule(report.clone()).await.unwrap();
    let stored = provider.list_schedules().await.unwrap();
    assert_eq!(stored[0].id, id);
    assert_eq!(stored[0].report, report);
    assert!(stored[0].last_run_at.is_none());
    let invalid = ScheduledReport {
        schedule: "invalid".into(),
        ..report
    };
    assert!(matches!(
        provider.schedule(invalid).await,
        Err(ReportError::InvalidSchedule)
    ));
    let delivery = Recorder::default();
    let scheduled = stamp("2026-01-12T09:30:01Z");
    let early = provider
        .run_due(
            &delivery,
            DueOptions {
                now: stamp("2026-01-12T09:29:00Z"),
                due: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(early.skipped, [id]);
    delivery.reject.store(true, Ordering::SeqCst);
    let failure = provider
        .run_due(
            &delivery,
            DueOptions {
                now: scheduled,
                due: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(failure.failed[0].id, id);
    assert!(
        provider.list_schedules().await.unwrap()[0]
            .last_run_at
            .is_none()
    );
    delivery.reject.store(false, Ordering::SeqCst);
    let (left, right) = tokio::join!(
        provider.run_due(
            &delivery,
            DueOptions {
                now: scheduled,
                due: None
            }
        ),
        provider.run_due(
            &delivery,
            DueOptions {
                now: scheduled,
                due: None
            }
        ),
    );
    let left = left.unwrap();
    let right = right.unwrap();
    assert_eq!([left.delivered, right.delivered].concat(), [id]);
    assert_eq!([left.skipped, right.skipped].concat(), [id]);
    assert_eq!(delivery.sent.lock().unwrap().as_slice(), &[id]);
    assert_eq!(
        provider.list_schedules().await.unwrap()[0].last_run_at,
        Some(scheduled)
    );
    provider.cancel_schedule(id).await.unwrap();
    assert!(provider.list_schedules().await.unwrap().is_empty());
}

#[derive(Default)]
struct Recorder {
    reject: AtomicBool,
    sent: Mutex<Vec<Uuid>>,
}

#[async_trait]
impl Delivery for Recorder {
    async fn deliver(&self, delivery: ReportDelivery) -> Result<(), ReportError> {
        assert_eq!(delivery.recipients, ["rust-fixture@example.test"]);
        assert_eq!(delivery.format, ExportFormat::Csv);
        assert!(delivery.data.starts_with(b"region,sold,orders\n"));
        if self.reject.load(Ordering::SeqCst) {
            return Err(ReportError::Delivery);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
        self.sent.lock().unwrap().push(delivery.schedule.id);
        Ok(())
    }
}

fn stamp(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value)
        .unwrap()
        .with_timezone(&Utc)
}

#[tokio::test]
async fn reporting_helpers_exports_filters_and_custom_due_predicate_contract() {
    assert_eq!(
        parse_cron_field("*/15", 0, 59)
            .unwrap()
            .into_iter()
            .collect::<Vec<_>>(),
        vec![0, 15, 30, 45]
    );
    assert_eq!(
        parse_cron_field("5/20", 0, 59)
            .unwrap()
            .into_iter()
            .collect::<Vec<_>>(),
        vec![5, 25, 45]
    );
    assert!(cron_matches("30 9 * * 1", stamp("2026-01-12T09:30:00Z")).unwrap());
    assert!(!cron_matches("30 9 * * 1", stamp("2026-01-12T09:31:00Z")).unwrap());
    assert!(matches!(
        parse_cron_field("*/0", 0, 59),
        Err(ReportError::InvalidSchedule)
    ));

    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    database
        .query(
            "CREATE TABLE \"metrics\" (id TEXT PRIMARY KEY, label TEXT, amount INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL)",
            &[],
        )
        .await
        .unwrap();
    for (id, label, amount, created) in [
        ("1", Some("alpha"), 10, "2026-02-01T01:00:00Z"),
        ("2", Some("+1+1"), 20, "2026-02-01T02:00:00Z"),
        ("3", Some("@SUM(A1)"), 30, "2026-02-02T03:00:00Z"),
        ("4", Some("\tcmd"), 40, "2026-02-02T04:00:00Z"),
        ("5", None, 50, "2026-02-03T05:00:00Z"),
    ] {
        database
            .query(
                "INSERT INTO \"metrics\" (id, label, amount, created_at) VALUES ($1, $2, $3, $4)",
                &[
                    Parameter::Text(id),
                    match label {
                        Some(text) => Parameter::Text(text),
                        None => Parameter::Null(molecule_api::database::ParameterType::Text),
                    },
                    Parameter::Integer(amount),
                    Parameter::Timestamp(stamp(created)),
                ],
            )
            .await
            .unwrap();
    }

    let provider = DatabaseReporting::open(database, Dialect::Sqlite, Options::default())
        .await
        .unwrap();

    // Filter operators (neq, gt, lt, lte, like, notIn, null eq/neq) + min/max measures.
    let agg: AggregateQuery = serde_json::from_value(json!({
        "table": "metrics",
        "measures": [
            {"field": "amount", "function": "min", "alias": "minAmount"},
            {"field": "amount", "function": "max", "alias": "maxAmount"},
            {"field": "*", "function": "count", "alias": "rows"}
        ],
        "filters": [
            {"field": "label", "operator": "neq", "value": null},
            {"field": "label", "operator": "notIn", "value": ["alpha"]},
            {"field": "amount", "operator": "gt", "value": 15},
            {"field": "amount", "operator": "lte", "value": 40}
        ]
    }))
    .unwrap();
    let res = provider.aggregate(&agg).await.unwrap();
    assert_eq!(res.total, 3);
    assert_eq!(res.rows[0]["minAmount"], 20);
    assert_eq!(res.rows[0]["maxAmount"], 40);
    assert_eq!(res.rows[0]["rows"], 3);

    let null_filter: AggregateQuery = serde_json::from_value(json!({
        "table": "metrics",
        "measures": [{"field": "*", "function": "count", "alias": "nullLabels"}],
        "filters": [{"field": "label", "operator": "eq", "value": null}]
    }))
    .unwrap();
    assert_eq!(
        provider.aggregate(&null_filter).await.unwrap().rows[0]["nullLabels"],
        1
    );

    let like_filter: AggregateQuery = serde_json::from_value(json!({
        "table": "metrics",
        "measures": [{"field": "*", "function": "count", "alias": "matched"}],
        "filters": [{"field": "label", "operator": "like", "value": "alp%"}]
    }))
    .unwrap();
    assert_eq!(
        provider.aggregate(&like_filter).await.unwrap().rows[0]["matched"],
        1
    );

    // CSV formula neutralization for +, @, \t.
    let formula_query = ReportQuery::Aggregate(
        serde_json::from_value(json!({
            "table": "metrics",
            "dimensions": ["label"],
            "measures": [{"field": "amount", "function": "sum", "alias": "sumAmount"}],
            "filters": [{"field": "label", "operator": "neq", "value": null}],
            "orderBy": [{"field": "sumAmount", "direction": "asc"}]
        }))
        .unwrap(),
    );
    let csv = String::from_utf8(
        provider
            .export(&formula_query, ExportFormat::Csv)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(csv.contains("\n'+1+1,20"));
    assert!(csv.contains("\n'@SUM(A1),30"));
    assert!(csv.contains("\n'\tcmd,40"));

    // Empty export across CSV, JSON, XLSX.
    let empty_query = ReportQuery::Aggregate(
        serde_json::from_value(json!({
            "table": "metrics",
            "dimensions": ["label"],
            "measures": [{"field": "amount", "function": "sum", "alias": "sumAmount"}],
            "filters": [{"field": "amount", "operator": "lt", "value": 0}]
        }))
        .unwrap(),
    );
    assert_eq!(
        provider
            .export(&empty_query, ExportFormat::Csv)
            .await
            .unwrap(),
        b""
    );
    assert_eq!(
        provider
            .export(&empty_query, ExportFormat::Json)
            .await
            .unwrap(),
        b"[]"
    );
    let empty_xlsx = String::from_utf8(
        provider
            .export(&empty_query, ExportFormat::Xlsx)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(empty_xlsx.contains("<Table></Table>"));

    // Time-series export across CSV, JSON, XLSX.
    let ts_query = ReportQuery::TimeSeries(
        serde_json::from_value(json!({
            "table": "metrics",
            "dateField": "created_at",
            "interval": "day",
            "measures": [{"field": "amount", "function": "sum", "alias": "total"}]
        }))
        .unwrap(),
    );
    let ts_csv =
        String::from_utf8(provider.export(&ts_query, ExportFormat::Csv).await.unwrap()).unwrap();
    assert!(ts_csv.starts_with("date,total\n"));
    assert!(ts_csv.contains("2026-02-01T00:00:00.000Z,30"));
    let ts_json: Value = serde_json::from_slice(
        &provider
            .export(&ts_query, ExportFormat::Json)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(ts_json.as_array().unwrap().len(), 3);
    let ts_xlsx = String::from_utf8(
        provider
            .export(&ts_query, ExportFormat::Xlsx)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(ts_xlsx.contains("2026-02-01T00:00:00.000Z"));
    assert!(ts_xlsx.contains("<Data ss:Type=\"Number\">30</Data>"));

    // is_schedule_due + custom DueOptions::due predicate overriding same-minute guard.
    let sched_report = ScheduledReport {
        name: "daily-metrics".into(),
        query: ts_query,
        format: ExportFormat::Json,
        schedule: "0 10 * * *".into(),
        recipients: vec!["ops@example.test".into()],
    };
    let sched_id = provider.schedule(sched_report).await.unwrap();
    let stored: StoredSchedule = provider.list_schedules().await.unwrap().remove(0);
    let run_at = stamp("2026-02-04T10:00:15Z");
    assert!(is_schedule_due(&stored, run_at).unwrap());

    struct CountingDelivery(Mutex<usize>);
    #[async_trait]
    impl Delivery for CountingDelivery {
        async fn deliver(&self, _report: ReportDelivery) -> Result<(), ReportError> {
            *self.0.lock().unwrap() += 1;
            Ok(())
        }
    }

    let delivery = CountingDelivery(Mutex::new(0));
    let first = provider
        .run_due(
            &delivery,
            DueOptions {
                now: run_at,
                due: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(first.delivered, vec![sched_id]);

    let updated = provider.list_schedules().await.unwrap().remove(0);
    assert!(!is_schedule_due(&updated, stamp("2026-02-04T10:00:45Z")).unwrap());
    assert!(is_schedule_due(&updated, stamp("2026-02-05T10:00:00Z")).unwrap());

    // Custom predicate forces re-delivery inside the same UTC minute.
    let always_due = |_s: &StoredSchedule, _now: DateTime<Utc>| true;
    let forced = provider
        .run_due(
            &delivery,
            DueOptions {
                now: stamp("2026-02-04T10:00:45Z"),
                due: Some(&always_due),
            },
        )
        .await
        .unwrap();
    assert_eq!(forced.delivered, vec![sched_id]);
    assert_eq!(*delivery.0.lock().unwrap(), 2);
}
