use std::sync::Arc;

use axum::{Json, Router, extract::State, http::HeaderMap, routing::post};
use molecule_api::{
    bond::Registry,
    database::{Cell, DATABASE, Database, ErrorKind, Parameter, ParameterType},
    notification_center::{
        BulkNotification, CreateNotification, NotificationCenter, NotificationQuery,
    },
};
use molecule_api_database_d1::{D1, RestBinding, RestOptions};
use molecule_api_notification_center_database::DatabaseNotificationCenter;
use molecule_api_sqlx::{FailureReporter, Sqlite};
use serde_json::{Map, Value, json};
use uuid::Uuid;

#[tokio::test]
async fn d1_rest_contract_runs_sqlite_with_real_reordered_parameters_and_normalized_rows() {
    let options = sqlite_fixture().await;
    let registry = Registry::default();
    registry.bond(
        DATABASE,
        Arc::new(D1::new(Arc::new(
            RestBinding::new("rust-d1-fixture-token", options).unwrap(),
        ))),
    );
    let db = registry.require(DATABASE).unwrap();
    assert!(!db.supports_interactive_transactions());
    assert_eq!(
        db.begin().await.err().unwrap().code(),
        Some("D1_INTERACTIVE_TRANSACTION_UNSUPPORTED")
    );
    let mut connection = db.connect().await.unwrap();
    connection.query("CREATE TABLE rust_notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, data BLOB, published INTEGER)", &[]).await.unwrap();
    let saved = db
        .query(
            "INSERT INTO rust_notes (id,title,data,published) VALUES ($2,$1,$4,$3)",
            &[
                Parameter::Text("Rust notes"),
                Parameter::Text("rust-note"),
                Parameter::Boolean(true),
                Parameter::Bytes(&[0, 128, 255]),
            ],
        )
        .await
        .unwrap();
    assert_eq!(saved.row_count, Some(1));

    let selected = db.query("SELECT id, title, data, published, '$1' AS literal FROM rust_notes /* $9 */ WHERE id = $1 OR id = $1", &[Parameter::Text("rust-note")]).await.unwrap();
    assert_eq!(selected.row_count, Some(1));
    let row = &selected.rows[0];
    assert_eq!(row["id"], Cell::Text("rust-note".into()));
    assert_eq!(row["title"], Cell::Text("Rust notes".into()));
    assert_eq!(row["literal"], Cell::Text("$1".into()));
    assert_eq!(row["data"], Cell::Bytes(vec![0, 128, 255]));
    assert_eq!(row["published"], Cell::Integer(1));
    assert!(selected.fields.iter().any(|field| field.name == "data"));

    let update = connection
        .query(
            "UPDATE rust_notes SET data = ?, published = ? WHERE id = ? RETURNING data",
            &[
                Parameter::Null(ParameterType::Bytes),
                Parameter::Boolean(false),
                Parameter::Text("rust-note"),
            ],
        )
        .await
        .unwrap();
    assert_eq!(update.row_count, Some(1));
    assert_eq!(update.rows[0]["data"], Cell::Null);
    let ignored = db
        .query("SELECT 1 AS number", &[Parameter::Text("unused")])
        .await
        .unwrap();
    assert_eq!(ignored.rows[0]["number"], Cell::Integer(1));

    let removed = db
        .query(
            "DELETE FROM rust_notes WHERE id = ?",
            &[Parameter::Text("rust-note")],
        )
        .await
        .unwrap();
    assert_eq!(removed.row_count, Some(1));
    assert_eq!(
        connection
            .query("SELECT id FROM rust_notes", &[])
            .await
            .unwrap()
            .row_count,
        Some(0)
    );
    db.close().await;
}

#[tokio::test]
async fn notification_bulk_is_atomic_on_sqlite_and_sequential_on_d1() {
    let sqlite: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let d1: Arc<dyn Database> = Arc::new(D1::new(Arc::new(
        RestBinding::new("rust-d1-fixture-token", sqlite_fixture().await).unwrap(),
    )));
    for (database, expected) in [(sqlite, 0), (d1, 1)] {
        let provider = DatabaseNotificationCenter::open(database.clone())
            .await
            .unwrap();
        database
            .query(
                "CREATE TRIGGER rust_reject_notification BEFORE INSERT ON notifications
                 WHEN NEW.title = 'rust-denied' BEGIN SELECT RAISE(ABORT, 'rust fixture'); END",
                &[],
            )
            .await
            .unwrap();
        let user = Uuid::new_v4();
        assert!(provider.send_bulk(Vec::new()).await.unwrap().is_empty());
        let notifications = ["rust-first", "rust-denied", "rust-last"]
            .into_iter()
            .map(|title| BulkNotification {
                user_id: user,
                notification: CreateNotification {
                    kind: "rust-bulk".into(),
                    title: title.into(),
                    body: "rust-fixture".into(),
                    data: None,
                    channels: None,
                },
            })
            .collect();
        assert!(provider.send_bulk(notifications).await.is_err());
        let page = provider
            .get_all(user, NotificationQuery::default())
            .await
            .unwrap();
        assert_eq!(page.total, expected);
        assert_eq!(
            page.items.first().map(|item| item.title.as_str()),
            (expected == 1).then_some("rust-first")
        );
    }
}

#[tokio::test]
async fn d1_refuses_bad_arity_and_classifies_remote_errors_without_statement_or_values() {
    let options = sqlite_fixture().await;
    let provider = D1::new(Arc::new(
        RestBinding::new("rust-d1-fixture-token", options).unwrap(),
    ));
    let error = provider
        .query("SELECT $2, ?", &[Parameter::Text("rust-fixture")])
        .await
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::InvalidParameters);
    for sql in [
        "SELECT $0",
        "SELECT $2",
        "SELECT ?1, ?",
        "SELECT ?, ?",
        "SELECT $999999999999999999999999",
    ] {
        let error = provider
            .query(sql, &[Parameter::Text("rust-fixture")])
            .await
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidParameters);
    }
    assert_eq!(
        provider
            .query("SELECT $1", &[Parameter::Integer(1), Parameter::Integer(2)])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidParameters
    );
    assert_eq!(
        provider
            .query("SELECT ?", &[Parameter::Integer(i64::MAX)])
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::InvalidParameters
    );
    let error = provider
        .query(
            "SELECT rust_forced_unique_error(?)",
            &[Parameter::Text("rust-synthetic-private-value")],
        )
        .await
        .unwrap_err();
    assert_eq!(error.kind(), ErrorKind::UniqueViolation);
    assert_eq!(error.code(), Some("7500"));
    assert!(!format!("{error:?} {error}").contains("rust-synthetic-private-value"));
}

async fn sqlite_fixture() -> RestOptions {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let path = "/client/v4/accounts/rust-fixture-account/d1/database/rust-fixture-db/query";
    let router = Router::new().route(path, post(handle)).with_state(database);
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/client/v4", socket.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(socket, router).await.unwrap() });
    RestOptions {
        base_url: origin,
        ..RestOptions::new("rust-fixture-account", "rust-fixture-db")
    }
}

async fn handle(
    State(db): State<Arc<Sqlite>>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Json<Value> {
    assert_eq!(headers["authorization"], "Bearer rust-d1-fixture-token");
    let sql = input["sql"].as_str().unwrap();
    let values = input["params"].as_array().unwrap();
    if sql.contains("rust_forced_unique_error") {
        return Json(
            json!({"success":false,"errors":[{"code":7500,"message":"D1_ERROR: UNIQUE constraint failed: rust-synthetic-private-value"}]}),
        );
    }
    let blobs = values
        .iter()
        .map(|value| {
            value.as_array().map(|value| {
                value
                    .iter()
                    .map(|n| n.as_u64().unwrap() as u8)
                    .collect::<Vec<_>>()
            })
        })
        .collect::<Vec<_>>();
    let params = values
        .iter()
        .zip(&blobs)
        .map(|(value, blob)| match value {
            Value::Array(_) => Parameter::Bytes(blob.as_deref().unwrap()),
            Value::String(text) => Parameter::Text(text),
            Value::Number(number) => number.as_i64().map_or_else(
                || Parameter::Float(number.as_f64().unwrap()),
                Parameter::Integer,
            ),
            Value::Null => Parameter::Null(ParameterType::Text),
            _ => panic!("unexpected D1 fixture binding"),
        })
        .collect::<Vec<_>>();
    let result = match db.query(sql, &params).await {
        Ok(result) => result,
        Err(_) if values.iter().any(|value| value == "rust-denied") => {
            return Json(
                json!({"success":false,"errors":[{"code":7500,"message":"D1_ERROR: fixture constraint"}]}),
            );
        }
        Err(error) => panic!("unexpected D1 fixture error: {error}"),
    };
    let rows = result
        .rows
        .into_iter()
        .map(|row| {
            row.into_iter()
                .map(|(name, cell)| {
                    let value = match cell {
                        Cell::Bytes(bytes) => json!(bytes),
                        Cell::Integer(number) => json!(number),
                        Cell::Float(number) => json!(number),
                        Cell::Text(text) => json!(text),
                        Cell::Boolean(boolean) => json!(boolean),
                        Cell::Json(value) => value,
                        Cell::Null => Value::Null,
                    };
                    (name, value)
                })
                .collect::<Map<String, Value>>()
        })
        .collect::<Vec<_>>();
    Json(
        json!({"success":true,"result":[{"success":true,"results":rows,"meta":{"changes":result.row_count}}]}),
    )
}
