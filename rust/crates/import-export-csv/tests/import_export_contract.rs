use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};

use molecule_api::database::Database;
use molecule_api::import_export::{
    CsvInput, ExportQuery, ImportExportError, ImportExportProvider, ImportJobState, ImportOptions,
    ImportRow,
};
use molecule_api_import_export_csv::{Config, CsvProvider};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::json;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_import_export_and_limits() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database).await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_import_export_and_limits() {
    let address = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure the isolated import/export database");
    assert!(
        address
            .rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database = Arc::new(
        Postgres::open(&address, FailureReporter::default())
            .await
            .unwrap(),
    );
    contract(database).await;
}

async fn contract(database: Arc<dyn Database>) {
    let table = format!("rust-import-{}", Uuid::new_v4().simple());
    database.query(&format!(r#"CREATE TABLE "{table}" (id TEXT PRIMARY KEY, label TEXT NOT NULL, score BIGINT NOT NULL DEFAULT 0, note TEXT)"#), &[]).await.unwrap();
    let result = tokio::spawn(run_contract(database.clone(), table.clone())).await;
    database
        .query(&format!(r#"DROP TABLE "{table}""#), &[])
        .await
        .unwrap();
    result.unwrap();
}

async fn run_contract(database: Arc<dyn Database>, table: String) {
    let provider = CsvProvider::new(
        database.clone(),
        Config {
            delimiter: ';',
            ..Config::default()
        },
    )
    .unwrap();
    let mut source = &b"id;display;note\r\nrust-first;\"hello & <one>\";\"=2+2\"\r\nrust-second;\"two; phrases\";\"one\r\ntwo\"\r\nrust-skip;skip;ignored\r\nrust-first;duplicate;ignored\r\n"[..];
    let seen = Mutex::new(Vec::new());
    let on_progress = |progress| seen.lock().unwrap().push(progress);
    let validate = |row: &ImportRow| row.get("id").and_then(|id| id.as_str()) != Some("rust-skip");
    let result = provider
        .import_csv(
            &table,
            CsvInput::Reader(&mut source),
            ImportOptions {
                mapping: [("display".into(), "label".into())].into(),
                batch_size: NonZeroU32::new(2),
                skip_duplicates: true,
                validate_row: Some(&validate),
                on_progress: Some(&on_progress),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        (result.total_rows, result.imported_rows, result.skipped_rows),
        (4, 2, 2)
    );
    assert!(result.errors.is_empty());
    assert_eq!(
        seen.into_inner()
            .unwrap()
            .into_iter()
            .map(|progress| progress.percentage)
            .collect::<Vec<_>>(),
        [50, 100]
    );
    let status = provider.get_job_status(result.job_id).await;
    assert_eq!(status.state, ImportJobState::Completed { result });
    assert_eq!(serde_json::to_value(status).unwrap()["status"], "completed");
    assert_eq!(
        provider.get_job_status(Uuid::new_v4()).await.state,
        ImportJobState::Pending
    );

    let result = provider
        .import_json(
            &table,
            vec![
                json!({"id":"rust-third","label":"Number","score":-7,"note":"-7.25"}),
                json!({"id":"rust-third","label":"Duplicate","score":3}),
                json!({"id":"rust-fourth","label":"Single","score":10,"note":null}),
            ],
            ImportOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        (result.total_rows, result.imported_rows, result.skipped_rows),
        (3, 2, 1)
    );
    assert_eq!(result.errors[0].row, 2);

    let query: ExportQuery = serde_json::from_value(json!({
        "columns":["id","label","note","score"],"orderBy":[{"field":"score","direction":"asc"},{"field":"id","direction":"asc"}],
        "filters":[{"field":"id","operator":"like","value":"rust-%"},{"field":"score","operator":"between","value":[-7,0]},{"field":"id","operator":"notIn","value":["rust-second"]}],
    })).unwrap();
    let json = provider.export_json(&table, query.clone()).await.unwrap();
    assert_eq!(json.len(), 2);
    assert_eq!(json[0]["id"], "rust-third");
    let csv = provider.export_csv(&table, query.clone()).await.unwrap();
    assert_eq!(
        String::from_utf8(csv).unwrap(),
        "id;label;note;score\nrust-third;Number;-7.25;-7\nrust-first;hello & <one>;'=2+2;0"
    );
    let excel = String::from_utf8(provider.export_excel(&table, query).await.unwrap()).unwrap();
    assert!(excel.contains("<Data ss:Type=\"Number\">-7</Data>"));
    assert!(excel.contains("hello &amp; &lt;one&gt;"));
    assert!(!excel.contains("ss:Formula"));

    let compact = CsvProvider::new(
        database,
        Config {
            max_import_bytes: 24,
            max_import_rows: 1,
            max_export_rows: NonZeroU32::MIN,
            ..Config::default()
        },
    )
    .unwrap();
    let mut over_bytes = &b"this import exceeds the fixture's byte cap"[..];
    assert_eq!(
        compact
            .import_csv(
                &table,
                CsvInput::Reader(&mut over_bytes),
                ImportOptions::default()
            )
            .await,
        Err(ImportExportError::TooManyBytes(24))
    );
    assert_eq!(
        over_bytes.len(),
        b"this import exceeds the fixture's byte cap".len() - 25
    );
    assert_eq!(
        compact
            .import_csv(
                &table,
                CsvInput::Bytes(b"id\none\ntwo\n"),
                ImportOptions::default()
            )
            .await,
        Err(ImportExportError::TooManyRows(1))
    );
    assert_eq!(
        compact
            .export_json(
                &table,
                ExportQuery {
                    limit: NonZeroU32::new(10),
                    ..ExportQuery::default()
                }
            )
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        provider
            .export_json("unknown;invalid", ExportQuery::default())
            .await,
        Err(ImportExportError::InvalidInput)
    );
}
