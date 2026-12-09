use std::sync::Arc;

use chrono::{DateTime, Utc};
use molecule_api::{
    bond::Registry,
    database::{Cell, DATABASE, Database, ErrorKind, Parameter},
};
#[cfg(feature = "mysql")]
use molecule_api_sqlx::Mysql;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_utilities::leaderboard::{
    Aggregation, Event, EventScope, Leaderboard, LeaderboardError, NamedWindow, Options, TieBreak,
    Window, compute, resolve_window,
};
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

fn date(value: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(value).unwrap().to_utc()
}

fn options(metric: String, window: Window) -> Options {
    Options {
        metric,
        window,
        scope_key: None,
        tie_break: TieBreak::UserId,
        limit: None,
        offset: 0,
        now: Some(date("2026-05-17T12:00:00Z")),
    }
}

fn score(user_id: &str, value: f64, when: &str, scope: Option<&str>) -> Event {
    Event {
        user_id: user_id.to_owned(),
        value,
        when: date(when),
        scope_key: scope.map(str::to_owned),
    }
}

#[test]
fn leaderboard_utc_windows_aggregation_and_competition_ranking_contract() {
    let reference = date("2026-12-31T23:59:59.999Z");
    let daily = resolve_window(Window::Named(NamedWindow::Daily), reference).unwrap();
    assert_eq!(daily.start, Some(date("2026-12-31T00:00:00Z")));
    assert_eq!(daily.end, Some(date("2027-01-01T00:00:00Z")));
    assert!(daily.contains(reference));
    assert!(!daily.contains(daily.end.unwrap()));
    assert_eq!(
        serde_json::to_value(
            resolve_window(Window::Named(NamedWindow::AllTime), reference).unwrap()
        )
        .unwrap(),
        json!({"start":null,"end":null})
    );
    let month = resolve_window(Window::Named(NamedWindow::Monthly), reference).unwrap();
    assert_eq!(month.start, Some(date("2026-12-01T00:00:00Z")));
    assert_eq!(month.end, Some(date("2027-01-01T00:00:00Z")));
    let week = resolve_window(
        Window::Named(NamedWindow::Weekly),
        date("2026-05-17T12:00:00Z"),
    )
    .unwrap();
    assert_eq!(week.start, Some(date("2026-05-11T00:00:00Z")));
    assert_eq!(week.end, Some(date("2026-05-18T00:00:00Z")));
    assert!(matches!(
        resolve_window(
            Window::Custom {
                start: reference,
                end: reference
            },
            reference
        ),
        Err(LeaderboardError::InvalidWindow)
    ));
    let mut options = options("rust-pure".to_owned(), Window::Named(NamedWindow::Weekly));
    let events = [
        score("rust-z", 6.0, "2026-05-11T00:00:00Z", None),
        score("rust-b", 6.0, "2026-05-16T00:00:00Z", None),
        score("rust-a", 8.0, "2026-05-12T00:00:00Z", None),
        score("rust-a", 3.0, "2026-05-16T00:00:00Z", None),
        score("rust-c", -4.0, "2026-05-17T00:00:00Z", None),
        score("rust-d", 90.0, "2026-05-18T00:00:00Z", None),
        score("rust-e", 91.0, "2026-05-10T23:59:59.999Z", None),
        score(
            "rust-f",
            92.0,
            "2026-05-17T00:00:00Z",
            Some("rust-other-board"),
        ),
    ];
    let ranked = compute(&events, &options, Aggregation::Sum).unwrap();
    assert_eq!(
        serde_json::to_value(ranked).unwrap(),
        json!([
            {"user_id":"rust-a","rank":1,"score":11.0},
            {"user_id":"rust-b","rank":2,"score":6.0,"tied":true},
            {"user_id":"rust-z","rank":2,"score":6.0,"tied":true},
            {"user_id":"rust-c","rank":4,"score":-4.0},
        ])
    );
    options.tie_break = TieBreak::None;
    let preserved = compute(&events, &options, Aggregation::Sum).unwrap();
    assert_eq!(preserved[1].user_id, "rust-z");
    assert_eq!(preserved[2].user_id, "rust-b");
    options.tie_break = TieBreak::Earliest;
    options.offset = 1;
    options.limit = Some(1);
    let one = compute(&events, &options, Aggregation::Sum).unwrap();
    assert_eq!(
        (one[0].user_id.as_str(), one[0].rank, one[0].tied),
        ("rust-z", 2, Some(true))
    );
    options.offset = 0;
    assert_eq!(
        compute(&events, &options, Aggregation::Count).unwrap()[0].score,
        2.0
    );
    assert_eq!(
        compute(&events, &options, Aggregation::Max).unwrap()[0].score,
        8.0
    );
    assert_eq!(
        compute(&events, &options, Aggregation::Latest).unwrap()[0].score,
        6.0
    );
    options.offset = events.len();
    assert!(
        compute(&events, &options, Aggregation::Sum)
            .unwrap()
            .is_empty()
    );
}

async fn persistence(database: Arc<dyn Database>) {
    let registry = Registry::default();
    assert_eq!(
        Leaderboard::from_registry(&registry)
            .await
            .err()
            .unwrap()
            .kind(),
        ErrorKind::InvalidParameters
    );
    registry.register(DATABASE, database.clone()).unwrap();
    let store = Leaderboard::from_registry(&registry).await.unwrap();
    Leaderboard::from_registry(&registry).await.unwrap();
    let metric = format!("rust-{}", Uuid::new_v4());
    let scope = "rust-scoped-board";
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let day = date("2026-05-17T00:00:00Z");
    let next_day = date("2026-05-18T00:00:00Z");
    let mut options = options(
        metric.clone(),
        Window::Custom {
            start: day,
            end: next_day,
        },
    );
    store
        .record_metric(first, &metric, 5.0, day, None)
        .await
        .unwrap();
    store
        .record_metric(first, &metric, 1.0, day, None)
        .await
        .unwrap();
    store
        .record_metric(second, &metric, 4.0, day, None)
        .await
        .unwrap();
    store
        .record_metric(second, &metric, 10.0, next_day, None)
        .await
        .unwrap();
    store
        .record_metric(second, &metric, 100.0, day, Some(scope))
        .await
        .unwrap();
    assert!(matches!(
        store
            .record_metric(first, &metric, f64::NAN, day, None)
            .await,
        Err(LeaderboardError::InvalidScore)
    ));
    let original = store.get(&options, Aggregation::Sum).await.unwrap();
    assert_eq!(
        original.iter().map(|entry| entry.score).collect::<Vec<_>>(),
        [6.0, 4.0]
    );
    assert_eq!(original[0].user_id, first.to_string());
    options.limit = Some(1);
    options.offset = 1;
    assert_eq!(
        store.get(&options, Aggregation::Sum).await.unwrap()[0].rank,
        2
    );
    let (a, b) = tokio::join!(
        store.rollup(options.clone(), Aggregation::Sum),
        store.rollup(options.clone(), Aggregation::Sum)
    );
    assert_eq!(a.unwrap(), original);
    assert_eq!(b.unwrap(), original);

    let parameters = [Parameter::Text(&metric)];
    let persisted = |row: &molecule_api::database::Row| match row.get("score") {
        Some(Cell::Float(value)) => *value,
        Some(Cell::Integer(value)) => *value as f64,
        _ => panic!("expected a persisted score"),
    };
    let rows = database
        .query(
            "SELECT score FROM leaderboard_rollups WHERE metric = $1 ORDER BY score DESC",
            &parameters,
        )
        .await
        .unwrap()
        .rows;
    assert_eq!(rows.iter().map(persisted).collect::<Vec<_>>(), [6.0, 4.0]);
    store
        .delete_events(&metric, EventScope::Unscoped)
        .await
        .unwrap();
    assert!(
        store
            .rollup(options.clone(), Aggregation::Count)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        database
            .query(
                "SELECT id FROM leaderboard_rollups WHERE metric = $1",
                &parameters
            )
            .await
            .unwrap()
            .rows
            .is_empty()
    );
    options.scope_key = Some(scope.to_owned());
    options.limit = None;
    options.offset = 0;
    let scoped = store.get(&options, Aggregation::Max).await.unwrap();
    assert_eq!(scoped[0].score, 100.0);
    assert_eq!(scoped[0].user_id, second.to_string());
    store
        .delete_events(&metric, EventScope::Named(scope))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(store.get(&options, Aggregation::Sum).await.unwrap()).unwrap(),
        Value::Array(Vec::new())
    );
    store
        .record_metric(first, &metric, 3.0, day, None)
        .await
        .unwrap();
    options.scope_key = None;
    options.window = Window::Named(NamedWindow::AllTime);
    assert_eq!(
        store
            .rollup(options.clone(), Aggregation::Sum)
            .await
            .unwrap()[0]
            .score,
        3.0
    );
    store.delete_events(&metric, EventScope::All).await.unwrap();
    assert!(
        store
            .rollup(options, Aggregation::Sum)
            .await
            .unwrap()
            .is_empty()
    );
    database.close().await;
}

#[tokio::test]
async fn leaderboard_sqlite_events_and_concurrent_rollup_contract() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    persistence(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn leaderboard_postgres_events_and_concurrent_rollup_contract() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("set the disposable PostgreSQL URL");
    let parsed = Url::parse(&url).unwrap_or_else(|_| panic!("invalid PostgreSQL test URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    persistence(Arc::new(database)).await;
}

#[cfg(feature = "mysql")]
#[tokio::test]
#[ignore = "requires a disposable MySQL database named rust-* in MOLECULE_TEST_MYSQL_URL"]
async fn leaderboard_mysql_events_and_concurrent_rollup_contract() {
    let url = std::env::var("MOLECULE_TEST_MYSQL_URL").expect("set the disposable MySQL URL");
    let address = Url::parse(&url).unwrap_or_else(|_| panic!("invalid MySQL test URL"));
    assert!(
        address.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Mysql::open(&url, FailureReporter::default()).await.unwrap();
    persistence(Arc::new(database)).await;
}
