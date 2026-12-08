use std::num::NonZeroU32;
use std::sync::Arc;

use molecule_api::data_store::{Comparison, DataStore, Filter, Identifier, Order, Page};
use molecule_api::database::{Cell, Database, ErrorKind, Parameter, ParameterType};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::json;
use url::Url;
use uuid::Uuid;

fn column(name: &str) -> Identifier {
    Identifier::new(name).unwrap()
}

#[tokio::test]
async fn sqlite_store_preserves_types_from_existing_declarations_and_uses_current_schema() {
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let table = column("rust-legacy-types");
    database
        .query(
            &format!(
                "CREATE TABLE {table} (id TEXT PRIMARY KEY, enabled BOOL, extra JSONB, invalid JSON, plain TEXT, flag BOOLEAN)"
            ),
            &[],
        )
        .await
        .unwrap();

    let store = DataStore::new(database.clone());
    let id = Parameter::Text("rust-existing");
    let object = json!({"labels": ["rust"], "count": 2});
    let created = store
        .create(
            &table,
            &[
                (column("id"), id),
                (column("enabled"), Parameter::Boolean(false)),
                (column("extra"), Parameter::Json(&object)),
                (column("invalid"), Parameter::Text("rust-invalid-json")),
                (column("plain"), Parameter::Text("[1,2]")),
                (column("flag"), Parameter::Float(0.25)),
            ],
            &[],
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(created["enabled"], Cell::Boolean(false));
    assert_eq!(created["extra"], Cell::Json(object));
    assert_eq!(created["invalid"], Cell::Text("rust-invalid-json".into()));
    assert_eq!(created["plain"], Cell::Text("[1,2]".into()));
    assert_eq!(created["flag"], Cell::Boolean(true));
    assert_eq!(store.find_by_id(&table, id).await.unwrap(), Some(created));

    let raw = database
        .query(
            &format!("SELECT enabled AS aliased, flag + 0 AS expression FROM {table}"),
            &[],
        )
        .await
        .unwrap();
    assert_eq!(raw.rows[0]["aliased"], Cell::Boolean(false));
    assert_eq!(raw.rows[0]["expression"], Cell::Float(0.25));

    let mut transaction = database.begin().await.unwrap();
    transaction
        .query(
            &format!("ALTER TABLE {table} ADD COLUMN later JSON DEFAULT '[]'"),
            &[],
        )
        .await
        .unwrap();
    let transactional = DataStore::in_transaction(transaction.as_mut());
    let updated = transactional
        .update_by_id(
            &table,
            id,
            &[
                (column("enabled"), Parameter::Integer(-1)),
                (column("extra"), Parameter::Null(ParameterType::Json)),
            ],
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(updated["enabled"], Cell::Boolean(true));
    assert_eq!(updated["extra"], Cell::Null);
    assert_eq!(updated["later"], Cell::Json(json!([])));
    transaction.rollback().await.unwrap();
    let removed = store.delete_by_id(&table, id).await.unwrap().unwrap();
    assert_eq!(removed["enabled"], Cell::Boolean(false));
    assert!(matches!(removed["extra"], Cell::Json(_)));
    assert!(!removed.contains_key("later"));
}

async fn store_contract(database: Arc<dyn Database>) {
    let table = column(&format!("rust-{}", Uuid::new_v4()));
    database
        .query(
            &format!(
                "CREATE TABLE {table} (id TEXT PRIMARY KEY, label TEXT UNIQUE, weight BIGINT)"
            ),
            &[],
        )
        .await
        .unwrap();
    let store = DataStore::new(database.clone());
    let id = Parameter::Text("rust-first");
    let fields = [
        (column("id"), id),
        (column("label"), Parameter::Text(r"rust-50%_Off\Now!")),
        (column("weight"), Parameter::Null(ParameterType::Integer)),
    ];
    let row = store.create(&table, &fields, &[]).await.unwrap().unwrap();
    assert_eq!(row["id"], Cell::Text("rust-first".into()));
    assert!(
        store
            .create(&table, &fields, &[column("id")])
            .await
            .unwrap()
            .is_none()
    );
    let filters = [Filter {
        column: column("weight"),
        comparison: Comparison::Equal(Parameter::Null(ParameterType::Integer)),
    }];
    assert_eq!(store.count(&table, &filters).await.unwrap(), 1);
    assert_eq!(
        store.find_one(&table, &filters).await.unwrap().unwrap()["weight"],
        Cell::Null
    );
    assert_eq!(
        store.delete_where(&table, &[]).await.unwrap_err().kind(),
        ErrorKind::InvalidParameters
    );
    assert!(Identifier::new("invalid column").is_err());

    let mut transaction = database.begin().await.unwrap();
    let lease = DataStore::in_transaction(transaction.as_mut());
    lease
        .update_by_id(&table, id, &[(column("weight"), Parameter::Integer(3))])
        .await
        .unwrap();
    assert_eq!(
        lease.find_by_id(&table, id).await.unwrap().unwrap()["weight"],
        Cell::Integer(3)
    );
    transaction.rollback().await.unwrap();
    assert_eq!(
        store.find_by_id(&table, id).await.unwrap().unwrap()["weight"],
        Cell::Null
    );

    store
        .create(
            &table,
            &[
                (column("id"), Parameter::Text("rust-second")),
                (column("weight"), Parameter::Integer(4)),
            ],
            &[],
        )
        .await
        .unwrap();
    let excluded = [Parameter::Integer(3), Parameter::Integer(5)];
    let matching = [Parameter::Integer(3), Parameter::Integer(4)];
    let with_null = [
        Parameter::Integer(3),
        Parameter::Null(ParameterType::Integer),
    ];
    for (comparison, expected) in [
        (Comparison::In(&[]), 0),
        (Comparison::NotIn(&[]), 2),
        (Comparison::NotIn(&excluded), 1),
        (Comparison::NotIn(&matching), 0),
        (Comparison::NotIn(&with_null), 0),
    ] {
        let filter = Filter {
            column: column("weight"),
            comparison,
        };
        assert_eq!(store.count(&table, &[filter]).await.unwrap(), expected);
    }
    for (comparison, expected) in [
        (Comparison::Like("RUST-5_%"), 1),
        (Comparison::Like(r"RUST-50\%\_OFF\\NOW!"), 1),
        (Comparison::Like("50%"), 0),
        (Comparison::ILike(r"%_oFf\n"), 1),
        (Comparison::ILike("!"), 1),
        (Comparison::ILike("_o_f"), 0),
        (Comparison::ILike("%off"), 0),
        (Comparison::ILike("'"), 0),
        (Comparison::ILike(""), 1),
    ] {
        let filter = Filter {
            column: column("label"),
            comparison,
        };
        assert_eq!(store.count(&table, &[filter]).await.unwrap(), expected);
    }
    let first = store
        .find_many(
            &table,
            &[],
            &[Order {
                column: column("id"),
                descending: true,
            }],
            Page {
                limit: NonZeroU32::MIN,
                offset: 1,
            },
        )
        .await
        .unwrap();
    assert_eq!(first[0]["id"], Cell::Text("rust-first".into()));
    assert!(store.delete_by_id(&table, id).await.unwrap().is_some());
    assert_eq!(store.count(&table, &[]).await.unwrap(), 1);
    database
        .query(&format!("DROP TABLE {table}"), &[])
        .await
        .unwrap();
    database.close().await;
}

#[tokio::test]
async fn sqlite_store_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    database
        .query("PRAGMA case_sensitive_like = ON", &[])
        .await
        .unwrap();
    store_contract(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_store_contract() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("the PostgreSQL test URL is invalid"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    store_contract(Arc::new(database)).await;
}
