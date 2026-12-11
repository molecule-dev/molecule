use std::{
    fs,
    num::{NonZeroU32, NonZeroU64},
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use molecule_api::{
    audit::{AUDIT, AuditEntry, AuditError, AuditProvider, AuditQuery, AuditRecord, ExportFormat},
    bond::Registry,
    data_store::Identifier,
    database::{DATABASE, Database, Parameter},
};
use molecule_api_audit_providers::{DatabaseAudit, FileAudit, FileOptions};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test]
async fn sqlite_audit_bond_persists_and_filters_legacy_record_shape() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    let database: Arc<dyn Database> = Arc::new(database);
    assert!(matches!(
        DatabaseAudit::with_table(Arc::clone(&database), "records; other_table"),
        Err(AuditError::InvalidOptions),
    ));
    exercise_database(database, "rust-audit-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed test database"]
async fn postgres_audit_bond_persists_and_filters_legacy_record_shape() {
    let endpoint =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the audit test database");
    assert!(
        endpoint
            .rsplit_once('/')
            .is_some_and(|(_, db)| db.starts_with("rust-"))
    );
    let database = Postgres::open(&endpoint, FailureReporter::default())
        .await
        .expect("open the audit test database");
    let database: Arc<dyn Database> = Arc::new(database);
    let fixture = format!("rust-audit-{}", Uuid::new_v4());
    let result = {
        let (database, fixture) = (Arc::clone(&database), fixture.clone());
        tokio::spawn(async move { exercise_database(database, &fixture).await }).await
    };
    database
        .query(
            "DELETE FROM audit_log WHERE resource = $1",
            &[Parameter::Text(&fixture)],
        )
        .await
        .expect("remove isolated audit fixtures");
    result.unwrap();
}

async fn exercise_database(database: Arc<dyn Database>, resource: &str) {
    let registry = Registry::default();
    assert!(registry.require(AUDIT).is_err());
    assert!(matches!(
        DatabaseAudit::from_registry(&registry, None),
        Err(AuditError::Unavailable)
    ));
    let _schema = DatabaseAudit::open(database.clone()).await.unwrap();
    registry.bond(DATABASE, database.clone());
    let audit = DatabaseAudit::from_registry(&registry, None).unwrap();
    registry.bond(AUDIT, Arc::new(audit));
    let audit = registry.require(AUDIT).unwrap();
    verify_query_and_export(&*audit, resource).await;
    database
        .query(
            "UPDATE audit_log SET timestamp = $2 WHERE resource = $1",
            &[
                Parameter::Text(resource),
                Parameter::Timestamp(chrono::Utc::now()),
            ],
        )
        .await
        .unwrap();
    let equal_time = audit
        .query(AuditQuery {
            resource: Some(resource.to_owned()),
            ..AuditQuery::default()
        })
        .await
        .unwrap();
    assert_eq!(equal_time.data.len(), 2);
    assert_eq!(equal_time.data[0].timestamp, equal_time.data[1].timestamp);
    assert!(equal_time.data[0].id > equal_time.data[1].id);

    let table_name = format!("rust-audit-{}", Uuid::new_v4().simple());
    let table = Identifier::new(&table_name).unwrap();
    database
        .query(
            &format!("CREATE TABLE {table} AS SELECT * FROM audit_log WHERE 1 = 0"),
            &[],
        )
        .await
        .unwrap();
    let custom = DatabaseAudit::from_registry(&registry, Some(&table_name)).unwrap();
    let resource = resource.to_owned();
    let result = tokio::spawn({
        let resource = resource.clone();
        async move { verify_query_and_export(&custom, &resource).await }
    })
    .await;
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    result.unwrap();
    assert_eq!(
        audit
            .query(AuditQuery {
                resource: Some(resource),
                ..AuditQuery::default()
            })
            .await
            .unwrap()
            .total,
        2
    );
}

async fn verify_query_and_export(audit: &dyn AuditProvider, resource: &str) {
    let mut first = event(resource, "rust-audit-actor", "create");
    first.details =
        Some(serde_json::from_value(json!({"before": [0, 1], "after": "rust-value"})).unwrap());
    first.resource_id = Some("rust-audit-record".to_owned());
    first.ip = Some("192.0.2.1".to_owned());
    first.user_agent = Some("agent, \"quoted\"\r\nvalue".to_owned());
    audit.log(first.clone()).await.unwrap();
    audit
        .log(event(resource, "rust-other-actor", "update"))
        .await
        .unwrap();

    let everything = AuditQuery {
        resource: Some(resource.to_owned()),
        per_page: Some(NonZeroU32::MIN),
        ..AuditQuery::default()
    };
    let first_page = audit.query(everything.clone()).await.unwrap();
    assert_eq!(first_page.total, 2);
    assert_eq!(first_page.total_pages, 2);
    assert_eq!(first_page.data.len(), 1);
    let second_page = audit
        .query(AuditQuery {
            page: NonZeroU32::new(2),
            ..everything.clone()
        })
        .await
        .unwrap();
    assert_eq!(second_page.data.len(), 1);
    assert_ne!(second_page.data[0].id, first_page.data[0].id);
    assert!(first_page.data[0].timestamp >= second_page.data[0].timestamp);
    let empty_page = audit
        .query(AuditQuery {
            page: NonZeroU32::new(3),
            ..everything
        })
        .await
        .unwrap();
    assert_eq!(empty_page.total, 2);
    assert!(empty_page.data.is_empty());
    let all = audit
        .export(
            AuditQuery {
                resource: Some(resource.to_owned()),
                page: NonZeroU32::new(3),
                per_page: Some(NonZeroU32::MIN),
                ..AuditQuery::default()
            },
            ExportFormat::Json,
        )
        .await
        .unwrap();
    let all: Vec<AuditRecord> = serde_json::from_slice(&all).unwrap();
    assert_eq!(all.len(), 2);
    let defaults = audit
        .query(AuditQuery {
            resource: Some(resource.to_owned()),
            ..AuditQuery::default()
        })
        .await
        .unwrap();
    assert_eq!(defaults.page.get(), 1);
    assert_eq!(defaults.per_page.get(), 20);
    assert_eq!(defaults.data, all);

    let mut query = AuditQuery {
        actor: Some(first.actor.clone()),
        action: Some(first.action.clone()),
        resource: Some(resource.to_owned()),
        resource_id: first.resource_id.clone(),
        ..AuditQuery::default()
    };
    let recorded = audit.query(query.clone()).await.unwrap().data.remove(0);
    assert!(Uuid::parse_str(&recorded.id).is_ok());
    assert_eq!(recorded.entry, first);
    query.start_date = Some(recorded.timestamp);
    query.end_date = Some(recorded.timestamp);
    assert_eq!(
        audit.query(query.clone()).await.unwrap().data.as_slice(),
        std::slice::from_ref(&recorded)
    );
    let csv = String::from_utf8(
        audit
            .export(query.clone(), ExportFormat::Csv)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        csv.starts_with("id,actor,action,resource,resourceId,details,ip,userAgent,timestamp\n")
    );
    assert!(csv.contains("\"agent, \"\"quoted\"\"\r\nvalue\""));
    let encoded = audit.export(query, ExportFormat::Json).await.unwrap();
    let output: Vec<AuditRecord> = serde_json::from_slice(&encoded).unwrap();
    assert_eq!(output, [recorded]);
}

#[tokio::test]
async fn file_audit_rotates_and_reads_existing_ndjson_without_losing_concurrent_appends() {
    let directory = Scratch::new();
    let file = FileAudit::new(FileOptions {
        directory: directory.0.clone(),
        max_file_size: NonZeroU64::MIN,
        prefix: "rust-audit".to_owned(),
    })
    .unwrap();
    let legacy = directory.0.join("rust-audit-2025-01-01.ndjson");
    fs::write(&legacy, concat!(
        "{\"id\":\"rust-old-record\",\"actor\":\"rust-legacy\",\"action\":\"create\",\"resource\":\"rust-legacy-resource\",\"timestamp\":\"2025-01-01T11:30:00.000Z\"}\n",
        "{malformed fixture}\n",
    )).unwrap();
    verify_query_and_export(&file, "rust-audit-file").await;

    let mut tasks = tokio::task::JoinSet::new();
    for index in 0..16 {
        let file = file.clone();
        tasks.spawn(async move {
            file.log(event(
                "rust-concurrent-audit",
                &format!("rust-actor-{index}"),
                "update",
            ))
            .await
        });
    }
    while let Some(result) = tasks.join_next().await {
        result.unwrap().unwrap();
    }
    let all = file.query(AuditQuery::default()).await.unwrap();
    assert_eq!(all.total, 19);
    assert_eq!(all.data.len(), 19);
    assert_eq!(all.data.last().unwrap().id, "rust-old-record");
    assert!(fs::read_dir(&directory.0).unwrap().count() > 2);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for entry in fs::read_dir(&directory.0).unwrap() {
            let entry = entry.unwrap();
            if entry.path() != legacy {
                assert_eq!(
                    entry.metadata().unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        }
    }
}

#[tokio::test]
#[ignore = "requires installing the exact published file audit provider"]
async fn file_audit_and_published_provider_share_ndjson_and_exports() {
    let module = std::env::var_os("MOLECULE_TEST_AUDIT_FILE_JS_MODULE")
        .expect("set MOLECULE_TEST_AUDIT_FILE_JS_MODULE to the published provider entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/file-audit-reference.mjs");
    let directory = Scratch::new();
    const RESOURCE: &str = "rust-audit-interop";
    let legacy = [
        ("rust-tie-🧪", "2020-01-01"),
        ("rust-tie-\u{e000}", "2020-01-01T02:00:00.000999+02:00"),
    ].map(|(id, timestamp)| {
        json!({"id": id, "actor":"rust-legacy", "resource": RESOURCE, "action":"read", "resourceId":"rust-legacy-id", "timestamp":timestamp}).to_string()
    });
    fs::write(
        directory.0.join("rust-audit-2020-01-01.ndjson"),
        format!("{}\n{{bad line}}\n{}\n", legacy[0], legacy[1]),
    )
    .unwrap();
    let audit = FileAudit::new(FileOptions {
        directory: directory.0.clone(),
        max_file_size: NonZeroU64::MIN,
        prefix: "rust-audit".to_owned(),
    })
    .unwrap();
    audit
        .log(AuditEntry {
            user_agent: Some("Rust fixture, version \"one\"".into()),
            ..event(RESOURCE, "rust-native", "create")
        })
        .await
        .unwrap();
    let reference = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(fixture)
        .arg(module)
        .arg(&directory.0)
        .output()
        .unwrap();
    assert!(
        reference.status.success(),
        "published file audit fixture failed"
    );
    let reference: Value = serde_json::from_slice(&reference.stdout).unwrap();

    let query = AuditQuery {
        resource: Some(RESOURCE.into()),
        ..AuditQuery::default()
    };
    let full = audit.query(query.clone()).await.unwrap();
    assert_eq!(full.total, 4);
    assert!(
        full.data
            .iter()
            .any(|record| record.entry.actor == "rust-node")
    );
    let page = audit
        .query(AuditQuery {
            page: NonZeroU32::new(2),
            per_page: NonZeroU32::new(2),
            ..query.clone()
        })
        .await
        .unwrap();
    let legacy_date = chrono::DateTime::parse_from_rfc3339("2020-01-01T00:00:00.0005Z")
        .unwrap()
        .to_utc();
    let at_legacy_date = audit
        .query(AuditQuery {
            actor: Some("rust-legacy".to_owned()),
            action: Some("read".to_owned()),
            resource_id: Some("rust-legacy-id".to_owned()),
            start_date: Some(legacy_date),
            end_date: Some(legacy_date),
            ..query.clone()
        })
        .await
        .unwrap();
    assert_eq!(at_legacy_date.total, 2);
    assert!(
        at_legacy_date
            .data
            .iter()
            .all(|record| record.timestamp.timestamp_subsec_nanos() == 0)
    );
    let json_export: Value = serde_json::from_slice(
        &audit
            .export(query.clone(), ExportFormat::Json)
            .await
            .unwrap(),
    )
    .unwrap();
    let csv_export =
        String::from_utf8(audit.export(query, ExportFormat::Csv).await.unwrap()).unwrap();
    assert_eq!(
        json!({"full": full, "page": page, "atLegacyDate": at_legacy_date, "jsonExport": json_export, "csvExport": csv_export}),
        reference
    );
}

#[tokio::test]
async fn file_audit_rotates_before_overflow_and_reads_past_bad_lines() {
    let directory = Scratch::new();
    let file = FileAudit::new(FileOptions {
        directory: directory.0.clone(),
        max_file_size: NonZeroU64::new(600).unwrap(),
        prefix: "rust-audit".to_owned(),
    })
    .unwrap();
    let base = directory.0.join(format!(
        "rust-audit-{}.ndjson",
        chrono::Utc::now().date_naive()
    ));
    let initial = [vec![b'x'; 579], vec![b'\n']].concat();
    fs::write(&base, &initial).unwrap();
    for actor in ["rust-actor-first", "rust-actor-second"] {
        file.log(event("rust-rotate", actor, "create"))
            .await
            .unwrap();
    }
    let log_files = fs::read_dir(&directory.0)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(log_files.len(), 2);
    assert_eq!(fs::read(&base).unwrap(), initial);
    let rotated = log_files
        .into_iter()
        .find(|entry| entry.path() != base)
        .unwrap();
    assert_eq!(
        fs::read_to_string(rotated.path()).unwrap().lines().count(),
        2
    );
    assert!(rotated.metadata().unwrap().len() <= 600);

    let legacy = directory.0.join("rust-audit-2025-01-01.ndjson");
    let mut bytes = Vec::new();
    for id in ["rust-alpha", "rust-zulu"] {
        bytes.extend_from_slice(
            &serde_json::to_vec(&json!({
                "id":id,"actor":"rust-legacy","action":"create","resource":"rust-legacy",
                "timestamp":"2025-01-01T11:30:00.000Z",
            }))
            .unwrap(),
        );
        bytes.extend_from_slice(&[b'\n', 0xff, b'\n']);
    }
    fs::write(legacy, bytes).unwrap();
    let records = file.query(AuditQuery::default()).await.unwrap();
    assert_eq!(records.total, 4);
    assert_eq!(records.data[2].id, "rust-zulu");
    assert_eq!(records.data[3].id, "rust-alpha");
    assert!(matches!(
        FileAudit::new(FileOptions {
            prefix: ".rust-hidden".to_owned(),
            ..FileOptions::default()
        }),
        Err(AuditError::InvalidOptions)
    ));
}

#[tokio::test]
async fn file_audit_recovers_appends_after_an_unterminated_legacy_record() {
    for ending in ["", "\n{\"id\":\"rust-interrupted"] {
        let directory = Scratch::new();
        let path = directory.0.join(format!(
            "rust-audit-{}.ndjson",
            chrono::Utc::now().date_naive()
        ));
        let legacy = json!({
            "id":"rust-legacy-before", "actor":"rust-audit-actor", "action":"read",
            "resource":"rust-audit-recovery", "timestamp":"2025-01-01T00:00:00.000Z",
        });
        fs::write(&path, format!("{legacy}{ending}")).unwrap();
        let file = FileAudit::new(FileOptions {
            directory: directory.0.clone(),
            prefix: "rust-audit".to_owned(),
            ..FileOptions::default()
        })
        .unwrap();
        file.log(event("rust-audit-recovery", "rust-audit-actor", "create"))
            .await
            .unwrap();
        let records = file.query(AuditQuery::default()).await.unwrap().data;
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].entry.action, "create");
        assert_eq!(records[1].id, "rust-legacy-before");
        assert!(fs::read(&path).unwrap().ends_with(b"\n"));
    }
}

#[tokio::test]
async fn file_audit_validates_paths_reports_missing_writes_and_exports_inert_csv() {
    let directory = Scratch::new();
    let invalid = FileAudit::new(FileOptions {
        directory: directory.0.clone(),
        prefix: "../ignored".to_owned(),
        ..FileOptions::default()
    });
    assert!(matches!(invalid, Err(AuditError::InvalidOptions)));
    let absent = FileAudit::new(FileOptions {
        directory: directory.0.join("absent"),
        ..FileOptions::default()
    })
    .unwrap();
    assert_eq!(absent.query(AuditQuery::default()).await.unwrap().total, 0);
    assert_eq!(
        absent
            .log(event("rust-audit-csv", "rust-file-actor", "create"))
            .await,
        Err(AuditError::Unavailable)
    );

    let file = FileAudit::new(FileOptions {
        directory: directory.0.clone(),
        ..FileOptions::default()
    })
    .unwrap();
    file.log(event("rust-audit-csv", "=2+3", "create"))
        .await
        .unwrap();
    let csv = String::from_utf8(
        file.export(AuditQuery::default(), ExportFormat::Csv)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(csv.contains(",'=2+3,create,"));
}

fn event(resource: &str, actor: &str, action: &str) -> AuditEntry {
    AuditEntry {
        actor: actor.to_owned(),
        action: action.to_owned(),
        resource: resource.to_owned(),
        ..AuditEntry::default()
    }
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-audit-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
