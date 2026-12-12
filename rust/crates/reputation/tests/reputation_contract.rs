use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use molecule_api::database::{Database, Parameter};
use molecule_api_reputation::{DEFAULT_LEVEL_THRESHOLDS, EventSource, Reputation, compute_level};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[test]
fn reputation_levels_use_inclusive_ascending_thresholds() {
    for (score, level) in [
        (-50, 0),
        (0, 0),
        (99, 0),
        (100, 1),
        (499, 1),
        (500, 2),
        (1000, 3),
        (5000, 4),
        (7500, 4),
    ] {
        assert_eq!(compute_level(score, DEFAULT_LEVEL_THRESHOLDS), level);
    }
    assert_eq!(compute_level(100, &[]), 0);
    assert_eq!(compute_level(20, &[0, 10, 20, 30]), 2);
}

async fn get(router: &Router, path: &str) -> (StatusCode, Value) {
    let response = router
        .clone()
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 32_000).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn exercise(database: Arc<dyn Database>) {
    let service = Reputation::open(database.clone()).await.unwrap();
    let app = service.router();
    let user = Uuid::new_v4();
    let other = Uuid::new_v4();
    let path = format!("/users/{user}/reputation");
    let (status, empty) = get(&app, &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        empty,
        json!({"userId":user,"score":0,"level":0,"updatedAt":"1970-01-01T00:00:00.000Z"})
    );

    let metadata = json!({"proof":"rust-fixture","nested":{"ok":true}});
    let source = EventSource {
        source_id: Some(format!("rust-post-{}", Uuid::new_v4())),
        metadata: metadata.as_object().cloned(),
    };
    let (first, second) = tokio::join!(
        service.record(user, "rust-post", 175, source.clone()),
        service.record(user, "rust-answer", 425, EventSource::default()),
    );
    assert_eq!(first.unwrap().user_id, user);
    assert_eq!(second.unwrap().user_id, user);
    let (status, current) = get(&app, &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(current["score"], 600);
    assert_eq!(current["level"], 2);
    let all = service.events(user, 50).await.unwrap();
    assert_eq!(all.len(), 2);
    let saved = all.iter().find(|row| row.kind == "rust-post").unwrap();
    assert_eq!(saved.source_id, source.source_id);
    assert_eq!(saved.metadata, source.metadata);
    let reduced = service
        .record(user, "rust-reversal", -550, EventSource::default())
        .await
        .unwrap();
    assert_eq!((reduced.score, reduced.level), (50, 0));
    assert_eq!(service.events(user, 1).await.unwrap().len(), 1);
    assert!(service.events(other, 50).await.unwrap().is_empty());

    let badge_kind = "rust-first-answer";
    let (initial, repeat) = tokio::join!(
        service.award_badge(user, badge_kind),
        service.award_badge(user, badge_kind)
    );
    let badge = initial.unwrap();
    assert_eq!(badge, repeat.unwrap());
    let badges_path = format!("/users/{user}/badges");
    let (status, badges) = get(&app, &badges_path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(badges[0]["id"], badge.id.to_string());
    assert_eq!(badges[0]["kind"], badge_kind);
    assert!(service.revoke_badge(user, badge_kind).await.unwrap());
    assert!(!service.revoke_badge(user, badge_kind).await.unwrap());
    assert_eq!(get(&app, &badges_path).await.1, json!([]));

    service
        .record(other, "rust-limit", i32::MAX, EventSource::default())
        .await
        .unwrap();
    assert!(
        service
            .record(other, "rust-overflow", 1, EventSource::default())
            .await
            .is_err()
    );
    assert_eq!(service.events(other, 50).await.unwrap().len(), 1);
    assert_eq!(service.score(other).await.unwrap().score, i32::MAX);
    for id in [user, other] {
        for sql in [
            r#"DELETE FROM badges WHERE "userId" = $1"#,
            r#"DELETE FROM reputation_events WHERE "userId" = $1"#,
            r#"DELETE FROM reputation_scores WHERE "userId" = $1"#,
        ] {
            database.query(sql, &[Parameter::Uuid(id)]).await.unwrap();
        }
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_reputation_persists_atomic_scores_and_idempotent_badges() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    exercise(Arc::new(database)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_reputation_persists_atomic_scores_and_idempotent_badges() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("Invalid PostgreSQL fixture URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    exercise(Arc::new(database)).await;
}
