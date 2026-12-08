use std::sync::Arc;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use chrono::DateTime;
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_activity_feed::{ActivityFeeds, ActivityStore, Dialect};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_activity_feed_preserves_actor_identity_filters_and_independent_seen_positions() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(db), Dialect::Sqlite, "rust-activities-sqlite").await;
}

#[tokio::test]
#[ignore = "requires MOLECULE_TEST_POSTGRESQL_URL pointing to a rust-prefixed database"]
async fn postgres_activity_feed_preserves_actor_identity_filters_and_independent_seen_positions() {
    let url =
        std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure the isolated database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let db: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-activity-{}", Uuid::new_v4().simple());
    let check = {
        let db = db.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { contract(db, Dialect::Postgres, &prefix).await }).await
    };
    let matching = format!("{prefix}%");
    db.query("DELETE FROM activity_seen_status WHERE \"userId\" IN (SELECT id FROM users WHERE username LIKE $1)",
        &[Parameter::Text(&matching)]).await.unwrap();
    db.query(
        "DELETE FROM activities WHERE \"resourceType\" = $1",
        &[Parameter::Text(&prefix)],
    )
    .await
    .unwrap();
    db.query(
        "DELETE FROM users WHERE username LIKE $1",
        &[Parameter::Text(&matching)],
    )
    .await
    .unwrap();
    check.unwrap();
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect, prefix: &str) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ActivityStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(ActivityFeeds::new(store, auth, Arc::new(Registry::default())).router());
    let (first, first_token) = signup(&app, &format!("{prefix}-one")).await;
    let (other, other_token) = signup(&app, &format!("{prefix}-two")).await;
    let path = format!("/activities/{prefix}/rust-project");
    for (method, route, key) in [
        ("GET", path.as_str(), "auth.unauthorized"),
        ("GET", "/activities/feed", "resource.error.unauthorized"),
        ("GET", "/activities/unseen", "resource.error.unauthorized"),
        ("POST", "/activities", "resource.error.unauthorized"),
        ("POST", "/activities/seen", "resource.error.unauthorized"),
    ] {
        let anonymous = call(&app, method, route, None, Value::Null).await;
        assert_eq!(anonymous.0, StatusCode::UNAUTHORIZED);
        assert_eq!(anonymous.1["errorKey"], key);
    }
    let invalid = call(
        &app,
        "POST",
        "/activities",
        Some(&first_token),
        json!({"action":"","resourceType":prefix,"resourceId":"rust-project"}),
    )
    .await;
    assert_eq!(invalid.0, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.1["errorKey"], "activityFeed.error.validationFailed");
    let metadata = json!({"tag":"rust-fixture","nested":{"ok":true}});
    let older = call(
        &app,
        "POST",
        "/activities",
        Some(&first_token),
        json!({
            "actorId":other, "action":"created", "resourceType":prefix,
            "resourceId":"rust-project","metadata":metadata,
        }),
    )
    .await;
    let newer = call(
        &app,
        "POST",
        "/activities",
        Some(&other_token),
        json!({
            "actorId":first, "action":"updated", "resourceType":prefix, "resourceId":"rust-project",
        }),
    )
    .await;
    assert_eq!(
        (older.0, newer.0),
        (StatusCode::CREATED, StatusCode::CREATED)
    );
    assert_eq!(older.1["actorId"], first);
    assert_eq!(newer.1["actorId"], other);
    assert_eq!(older.1["metadata"], metadata);
    assert!(newer.1["metadata"].is_null());
    assert!(
        older.1["createdAt"]
            .as_str()
            .is_some_and(|time| time.ends_with('Z'))
    );
    let older_id: Uuid = older.1["id"].as_str().unwrap().parse().unwrap();
    let newer_id: Uuid = newer.1["id"].as_str().unwrap().parse().unwrap();
    // Timestamp precision is independent of when the request happens to complete.
    for (index, id) in [older_id, newer_id].into_iter().enumerate() {
        let at = DateTime::from_timestamp(1_794_000_000 + index as i64, 0).unwrap();
        database
            .query(
                "UPDATE activities SET \"createdAt\" = $1 WHERE id = $2",
                &[Parameter::Timestamp(at), Parameter::Uuid(id)],
            )
            .await
            .unwrap();
    }
    let feed = format!("/activities/feed?resourceType={prefix}&limit=1&offset=1");
    let listed = call(&app, "GET", &feed, Some(&other_token), Value::Null).await;
    assert_eq!(listed.1["total"], 2);
    assert_eq!(listed.1["limit"], 1);
    assert_eq!(listed.1["offset"], 1);
    assert_eq!(listed.1["data"][0]["id"], older.1["id"]);
    let filtered = format!("/activities/feed?resourceType={prefix}&action=updated&limit=9000");
    let filtered = call(&app, "GET", &filtered, Some(&first_token), Value::Null).await;
    assert_eq!(filtered.1["limit"], 500);
    assert_eq!(filtered.1["total"], 1);
    assert_eq!(filtered.1["data"][0]["id"], newer.1["id"]);
    let timeline = call(&app, "GET", &path, Some(&first_token), Value::Null).await;
    assert_eq!(timeline.1["total"], 2);
    assert_eq!(timeline.1["data"][0]["id"], newer.1["id"]);
    let empty = call(
        &app,
        "GET",
        &format!("{path}-elsewhere"),
        Some(&first_token),
        Value::Null,
    )
    .await;
    assert_eq!(empty.1, json!({"data":[],"total":0,"limit":20,"offset":0}));
    let first_before = count(&app, &first_token).await;
    let other_before = count(&app, &other_token).await;
    assert_eq!(first_before, other_before);
    assert!(first_before >= 2);
    let marked = call(
        &app,
        "POST",
        "/activities/seen",
        Some(&first_token),
        json!({"upToId":older_id}),
    )
    .await;
    assert_eq!(marked.0, StatusCode::NO_CONTENT);
    assert!(count(&app, &first_token).await >= 1);
    let (one, two) = tokio::join!(
        call(
            &app,
            "POST",
            "/activities/seen",
            Some(&first_token),
            json!({"upToId":newer_id})
        ),
        call(
            &app,
            "POST",
            "/activities/seen",
            Some(&first_token),
            json!({"upToId":newer_id})
        ),
    );
    assert_eq!(
        (one.0, two.0),
        (StatusCode::NO_CONTENT, StatusCode::NO_CONTENT)
    );
    assert!(count(&app, &first_token).await < first_before);
    assert_eq!(count(&app, &other_token).await, other_before);
}

async fn count(app: &Router, token: &str) -> u64 {
    let (status, body) = call(app, "GET", "/activities/unseen", Some(token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    body["count"].as_u64().unwrap()
}

async fn signup(app: &Router, username: &str) -> (String, String) {
    let signup = call(
        app,
        "POST",
        "/users",
        None,
        json!({"username":username,"password":Uuid::new_v4().to_string()}),
    )
    .await;
    assert_eq!(signup.0, StatusCode::CREATED);
    (
        signup.1["user"]["id"].as_str().unwrap().to_owned(),
        signup.1["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        request = request.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(
            request
                .body(if body.is_null() {
                    Body::empty()
                } else {
                    Body::from(body.to_string())
                })
                .unwrap(),
        )
        .await
        .unwrap();
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 128 * 1024).await.unwrap();
    (
        parts.status,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
