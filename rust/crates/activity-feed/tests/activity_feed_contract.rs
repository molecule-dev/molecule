use std::{path::Path, process::Command, sync::Arc};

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
async fn sqlite_activity_feed_validates_payloads_paginates_timelines_and_tracks_post_seen_unseen() {
    let db: Arc<dyn Database> = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(db.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ActivityStore::open(db.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(ActivityFeeds::new(store, auth, Arc::new(Registry::default())).router());
    let (_, alice_token) = signup(&app, "rust-act-alice").await;
    let (_, bob_token) = signup(&app, "rust-act-bob").await;

    // Validation bounds: >255 chars, non-object metadata, invalid mark-seen payloads
    let too_long = "x".repeat(256);
    for body in [
        json!({"action": too_long, "resourceType": "post", "resourceId": "p1"}),
        json!({"action": "ok", "resourceType": too_long, "resourceId": "p1"}),
        json!({"action": "ok", "resourceType": "post", "resourceId": too_long}),
        json!({"action": "ok", "resourceType": "post", "resourceId": "p1", "metadata": null}),
        json!({"action": "ok", "resourceType": "post", "resourceId": "p1", "metadata": []}),
        json!({"action": "ok", "resourceType": "post", "resourceId": "p1", "metadata": "bad"}),
    ] {
        let (status, resp) = call(&app, "POST", "/activities", Some(&alice_token), body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(resp["errorKey"], "activityFeed.error.validationFailed");
    }
    for body in [
        json!({}),
        json!({"upToId": ""}),
        json!({"upToId": too_long}),
    ] {
        let (status, resp) = call(&app, "POST", "/activities/seen", Some(&alice_token), body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(resp["errorKey"], "activityFeed.error.validationFailed");
    }

    // Create 3 activities for one resource at strictly increasing timestamps
    let mut ids = Vec::new();
    for (index, action) in ["created", "edited", "published"].into_iter().enumerate() {
        let (status, created) = call(
            &app,
            "POST",
            "/activities",
            Some(&alice_token),
            json!({
                "action": action,
                "resourceType": "doc",
                "resourceId": "doc-42",
                "metadata": {"step": index}
            }),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let id: Uuid = created["id"].as_str().unwrap().parse().unwrap();
        let at = DateTime::from_timestamp(1_795_000_000 + index as i64 * 10, 0).unwrap();
        db.query(
            "UPDATE activities SET \"createdAt\" = $1 WHERE id = $2",
            &[Parameter::Timestamp(at), Parameter::Uuid(id)],
        )
        .await
        .unwrap();
        ids.push(id);
    }

    // Back-to-back pagination over timeline is stable with no skips/duplicates and clamps limit
    let p0 = call(
        &app,
        "GET",
        "/activities/doc/doc-42?limit=1&offset=0",
        Some(&bob_token),
        Value::Null,
    )
    .await;
    let p1 = call(
        &app,
        "GET",
        "/activities/doc/doc-42?limit=1&offset=1",
        Some(&bob_token),
        Value::Null,
    )
    .await;
    let p2 = call(
        &app,
        "GET",
        "/activities/doc/doc-42?limit=1&offset=2",
        Some(&bob_token),
        Value::Null,
    )
    .await;
    assert_eq!(p0.1["total"], 3);
    assert_eq!(p0.1["data"][0]["id"], ids[2].to_string());
    assert_eq!(p1.1["data"][0]["id"], ids[1].to_string());
    assert_eq!(p2.1["data"][0]["id"], ids[0].to_string());

    let clamped = call(
        &app,
        "GET",
        "/activities/doc/doc-42?limit=999999&offset=bad",
        Some(&bob_token),
        Value::Null,
    )
    .await;
    assert_eq!(clamped.1["limit"], 500);
    assert_eq!(clamped.1["offset"], 0);
    assert_eq!(clamped.1["data"].as_array().unwrap().len(), 3);

    // Invalid limit=0 defaults to 20
    let fallback = call(
        &app,
        "GET",
        "/activities/feed?limit=0&offset=-5",
        Some(&bob_token),
        Value::Null,
    )
    .await;
    assert_eq!(fallback.1["limit"], 20);
    assert_eq!(fallback.1["offset"], 0);

    // Mark seen up to latest -> unseen drops to 0, then a new activity raises it back to 1
    assert_eq!(count(&app, &alice_token).await, 3);
    assert_eq!(count(&app, &bob_token).await, 3);
    let (seen_status, _) = call(
        &app,
        "POST",
        "/activities/seen",
        Some(&alice_token),
        json!({"upToId": ids[2]}),
    )
    .await;
    assert_eq!(seen_status, StatusCode::NO_CONTENT);
    assert_eq!(count(&app, &alice_token).await, 0);
    assert_eq!(count(&app, &bob_token).await, 3);

    let (post_status, later) = call(
        &app,
        "POST",
        "/activities",
        Some(&bob_token),
        json!({"action": "commented", "resourceType": "doc", "resourceId": "doc-42"}),
    )
    .await;
    assert_eq!(post_status, StatusCode::CREATED);
    let later_id: Uuid = later["id"].as_str().unwrap().parse().unwrap();
    let later_at = DateTime::from_timestamp(1_795_000_100, 0).unwrap();
    db.query(
        "UPDATE activities SET \"createdAt\" = $1 WHERE id = $2",
        &[Parameter::Timestamp(later_at), Parameter::Uuid(later_id)],
    )
    .await
    .unwrap();
    assert_eq!(count(&app, &alice_token).await, 1);
    assert_eq!(count(&app, &bob_token).await, 4);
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

#[tokio::test]
#[ignore = "requires the pinned published Express resource and an isolated PostgreSQL database"]
async fn activity_feed_matches_published_routes_on_live_postgres() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("configure an isolated PostgreSQL database");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let db: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let prefix = format!("rust-feed-{}", Uuid::new_v4().simple());
    let trial = {
        let db = db.clone();
        let prefix = prefix.clone();
        tokio::spawn(async move { compare_published_routes(db, &url, &prefix).await }).await
    };
    let matching = format!("{prefix}%");
    db.query(
        "DELETE FROM activity_seen_status WHERE \"userId\" IN (SELECT id FROM users WHERE username LIKE $1)",
        &[Parameter::Text(&matching)],
    ).await.unwrap();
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
    trial.unwrap();
}

async fn compare_published_routes(db: Arc<dyn Database>, url: &str, prefix: &str) {
    let key = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::new(db.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = ActivityStore::open(db.clone(), Dialect::Postgres)
        .await
        .unwrap();
    let app = auth
        .router()
        .merge(ActivityFeeds::new(store, auth, Arc::new(Registry::default())).router());
    let (actor, token) = signup(&app, &format!("{prefix}-actor")).await;
    let (other, _) = signup(&app, &format!("{prefix}-other")).await;
    let (status, original) = call(
        &app,
        "POST",
        "/activities",
        Some(&token),
        json!({
            "action":"rust-native", "resourceType":prefix, "resourceId":"rust-target",
            "metadata":{"origin":"rust-native"},
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let native_id: Uuid = original["id"].as_str().unwrap().parse().unwrap();
    db.query(
        "UPDATE activities SET \"createdAt\" = $1 WHERE id = $2",
        &[
            Parameter::Timestamp(DateTime::from_timestamp(1_690_000_000, 0).unwrap()),
            Parameter::Uuid(native_id),
        ],
    )
    .await
    .unwrap();
    let output = tokio::task::spawn_blocking({
        let actor = actor.clone();
        let other = other.clone();
        let prefix = prefix.to_owned();
        let url = url.to_owned();
        move || {
            let fixture = std::env::var_os("MOLECULE_TEST_ACTIVITY_FEED_JS_MODULES").unwrap();
            let script =
                Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/activity-feed-reference.mjs");
            Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .env("MOLECULE_TEST_POSTGRESQL_URL", url)
                .arg(script)
                .arg(fixture)
                .arg(&prefix)
                .arg(actor)
                .arg(other)
                .arg(native_id.to_string())
                .output()
                .unwrap()
        }
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "published activity feed fixture failed"
    );
    let reference: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reference["posted"]["actorId"], other);
    assert_eq!(reference["posted"]["metadata"]["origin"], "rust-published");
    let native_feed = call(
        &app,
        "GET",
        &format!(
            "/activities/feed?resourceType={prefix}&limit=1draft&limit=8&offset=1draft&offset=0"
        ),
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(
        json!([native_feed.0.as_u16(), native_feed.1]),
        reference["feed"]
    );
    let native_timeline = call(
        &app,
        "GET",
        &format!("/activities/{prefix}/rust-target"),
        Some(&token),
        Value::Null,
    )
    .await;
    assert_eq!(
        json!([native_timeline.0.as_u16(), native_timeline.1]),
        reference["timeline"]
    );
    let validation = call(
        &app,
        "POST",
        "/activities",
        Some(&token),
        json!({
            "action":42,"resourceType":"","metadata":[],
        }),
    )
    .await;
    assert_eq!(
        json!([validation.0.as_u16(), validation.1]),
        reference["invalidActivity"]
    );
    let invalid_cursor = call(
        &app,
        "POST",
        "/activities/seen",
        Some(&token),
        json!({
            "upToId":"rust-invalid-cursor",
        }),
    )
    .await;
    assert_eq!(
        json!([invalid_cursor.0.as_u16(), invalid_cursor.1]),
        reference["invalidCursor"]
    );
    let mark = call(
        &app,
        "POST",
        "/activities/seen",
        Some(&token),
        json!({
            "upToId":reference["posted"]["id"],
        }),
    )
    .await;
    assert_eq!(mark.0, StatusCode::NO_CONTENT);
    let count = count(&app, &token).await;
    assert_eq!(json!(count), reference["unseenAfterPublishedMark"]);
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
    let previous = count(&app, &first_token).await;
    let unknown = call(
        &app,
        "POST",
        "/activities/seen",
        Some(&first_token),
        json!({"upToId":"rust-unrecognized-cursor"}),
    )
    .await;
    match dialect {
        Dialect::Sqlite => {
            assert_eq!(unknown.0, StatusCode::NO_CONTENT);
            assert_eq!(count(&app, &first_token).await, first_before);
        }
        Dialect::Postgres => {
            assert_eq!(unknown.0, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(unknown.1["errorKey"], "activityFeed.error.markSeenFailed");
            assert_eq!(count(&app, &first_token).await, previous);
        }
    }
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
