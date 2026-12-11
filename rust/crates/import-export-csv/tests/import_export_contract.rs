use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};

use molecule_api::bond::{Configure, Registry};
use molecule_api::database::{Database, SqlDialect};
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api::import_export::{
    CsvInput, ExportQuery, IMPORT_EXPORT, ImportExportClient, ImportExportClientError,
    ImportExportError, ImportExportProvider, ImportJobState, ImportOptions, ImportRow,
};
use molecule_api_import_export_csv::{Config, CsvProvider, format_csv, format_excel, parse_csv};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::json;
use uuid::Uuid;

struct Messages;

impl Translator for Messages {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[test]
fn csv_format_helpers_match_published_bom_and_projection_behavior() {
    let rows = parse_csv("\u{feff}\u{feff}key;label\r\nrust-empty\r\n", ';', 1).unwrap();
    assert_eq!(
        serde_json::to_value(rows).unwrap(),
        json!([{"\u{feff}key":"rust-empty", "label":""}])
    );
    assert_eq!(
        parse_csv("id\nrust-1\nrust-2", ',', 1),
        Err(ImportExportError::TooManyRows(1))
    );
    let rows = [serde_json::from_value(json!({"id":"rust-one","label":"=2+2"})).unwrap()];
    let columns = ["label".to_owned(), "id".to_owned()];
    assert_eq!(
        format_csv(&rows, Some(&columns), ';'),
        b"label;id\n'=2+2;rust-one"
    );
    let excel = String::from_utf8(format_excel(&rows, Some(&columns))).unwrap();
    assert!(excel.contains("<Row><Cell><Data ss:Type=\"String\">label</Data></Cell><Cell><Data ss:Type=\"String\">id</Data></Cell></Row>"));
}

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
    let bigint_as_text = database.sql_dialect() == SqlDialect::Postgres;
    let provider: Arc<dyn ImportExportProvider> = Arc::new(
        CsvProvider::new(
            database.clone(),
            Config {
                delimiter: ';',
                ..Config::default()
            },
        )
        .unwrap(),
    );
    let registry = Registry::default();
    let client = ImportExportClient::new(&registry);
    assert!(!client.has_provider());
    assert!(registry.validate_bonds().is_err());
    assert!(
        client
            .provider()
            .err()
            .unwrap()
            .to_string()
            .contains("ImportExport provider not configured")
    );
    registry.bond(I18N, Arc::new(Messages));
    assert_eq!(
        client.provider().err().unwrap().to_string(),
        "rust-importExport.error.noProvider"
    );
    client.set_provider(provider.clone()).unwrap();
    registry.bond(IMPORT_EXPORT, provider.clone());
    assert!(registry.validate_bonds().is_ok());
    assert!(client.has_provider());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &provider));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_provider(provider).is_err());
    assert!(!ImportExportClient::new(&Registry::default()).has_provider());
    assert_eq!(
        serde_json::to_value(ExportQuery::default()).unwrap(),
        json!({})
    );
    let mut source = &b"id;display;note\r\nrust-first;\"hello & <one>\";\"=2+2\"\r\nrust-second;\"two; phrases\";\"one\r\ntwo\"\r\nrust-skip;skip;ignored\r\nrust-first;duplicate;ignored\r\n"[..];
    let seen = Mutex::new(Vec::new());
    let on_progress = |progress| seen.lock().unwrap().push(progress);
    let validate = |row: &ImportRow| row.get("id").and_then(|id| id.as_str()) != Some("rust-skip");
    let result = client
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
    let status = client.job_status(result.job_id).await.unwrap();
    assert_eq!(status.state, ImportJobState::Completed { result });
    assert_eq!(serde_json::to_value(status).unwrap()["status"], "completed");
    assert_eq!(
        client.job_status(Uuid::new_v4()).await.unwrap().state,
        ImportJobState::Pending
    );

    let result = client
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

    let request = json!({
        "columns":["id","label","note","score"],"orderBy":[{"field":"score","direction":"asc"},{"field":"id","direction":"asc"}],
        "filters":[{"field":"id","operator":"like","value":"rust-%"},{"field":"score","operator":"between","value":[-7,0]},{"field":"id","operator":"notIn","value":["rust-second"]}],
    });
    let query: ExportQuery = serde_json::from_value(request.clone()).unwrap();
    assert_eq!(serde_json::to_value(&query).unwrap(), request);
    let json = client.export_json(&table, query.clone()).await.unwrap();
    assert_eq!(json.len(), 2);
    assert_eq!(json[0]["id"], "rust-third");
    assert_eq!(
        json[0]["score"],
        if bigint_as_text {
            json!("-7")
        } else {
            json!(-7)
        }
    );
    let csv = client.export_csv(&table, query.clone()).await.unwrap();
    assert_eq!(
        String::from_utf8(csv).unwrap(),
        "id;label;note;score\nrust-third;Number;-7.25;-7\nrust-first;hello & <one>;'=2+2;0"
    );
    let excel = String::from_utf8(client.export_excel(&table, query).await.unwrap()).unwrap();
    let kind = if bigint_as_text { "String" } else { "Number" };
    assert!(excel.contains(&format!("<Data ss:Type=\"{kind}\">-7</Data>")));
    assert!(excel.contains("hello &amp; &lt;one&gt;"));
    assert!(!excel.contains("ss:Formula"));

    let schema_order: ExportQuery = serde_json::from_value(json!({
        "orderBy": [{"field":"score","direction":"asc"}], "limit": 1
    }))
    .unwrap();
    let csv = client
        .export_csv(&table, schema_order.clone())
        .await
        .unwrap();
    assert_eq!(
        csv.as_slice(),
        b"id;label;score;note\nrust-third;Number;-7;-7.25"
    );
    let excel =
        String::from_utf8(client.export_excel(&table, schema_order).await.unwrap()).unwrap();
    assert!(excel.contains(concat!(
        "<Row><Cell><Data ss:Type=\"String\">id</Data></Cell>",
        "<Cell><Data ss:Type=\"String\">label</Data></Cell>",
        "<Cell><Data ss:Type=\"String\">score</Data></Cell>",
        "<Cell><Data ss:Type=\"String\">note</Data></Cell></Row>"
    )));

    const LARGE_SCORE: i64 = 9_007_199_254_740_993;
    let large_value = client
        .import_json(
            &table,
            vec![json!({"id":"rust-large","label":"-recorded","score":LARGE_SCORE})],
            ImportOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(large_value.imported_rows, 1);
    let large_query: ExportQuery = serde_json::from_value(json!({
        "columns": ["score"], "filters": [{"field":"id","operator":"eq","value":"rust-large"}]
    }))
    .unwrap();
    let large_json = client
        .export_json(&table, large_query.clone())
        .await
        .unwrap();
    let expected = if bigint_as_text {
        json!("9007199254740993")
    } else {
        json!(LARGE_SCORE)
    };
    assert_eq!(large_json[0]["score"], expected);
    let large_excel = String::from_utf8(
        client
            .export_excel(&table, large_query.clone())
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(large_excel.contains(&format!("<Data ss:Type=\"{kind}\">9007199254740993</Data>")));
    let apostrophe = CsvProvider::new(
        database.clone(),
        Config {
            delimiter: '\'',
            ..Config::default()
        },
    )
    .unwrap();
    let quoted = apostrophe
        .export_csv(
            &table,
            ExportQuery {
                columns: Some(vec!["label".into(), "score".into()]),
                ..large_query
            },
        )
        .await
        .unwrap();
    assert_eq!(
        quoted.as_slice(),
        b"label'score\n\"'-recorded\"'9007199254740993"
    );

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
    assert!(matches!(
        client
            .export_json("unknown;invalid", ExportQuery::default())
            .await,
        Err(ImportExportClientError::Provider(
            ImportExportError::InvalidInput
        ))
    ));
}
