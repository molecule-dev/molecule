use std::sync::Arc;

use async_trait::async_trait;
use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::{StatusCode, header};
use chrono::{DateTime, TimeDelta, Utc};
use molecule_api::database::{Database, Parameter};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use molecule_api_streak::{
    Config, ConfigResolver, Overrides, Streak, StreakResource, Streaks, compute_update,
    consume_freeze, is_stale,
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

#[test]
fn streak_rolling_windows_freezes_and_out_of_order_events_match_the_engine_contract() {
    let user = Uuid::new_v4();
    let at = "2026-03-07T23:00:00-05:00"
        .parse::<DateTime<Utc>>()
        .unwrap();
    let config = Config {
        overrides: Overrides {
            freezes_per_period: 1,
            ..Overrides::default()
        },
        ..Config::new("rust-lesson")
    };
    let first = compute_update(None, user, &config, at);
    assert_eq!(
        first,
        compute_update(
            Some(Streak::initial(user, &config.activity_kind, at)),
            user,
            &config,
            at
        )
    );
    let same = compute_update(Some(first.state), user, &config, at + TimeDelta::hours(2));
    assert_eq!(same.state.current_streak, 1);
    let next = compute_update(Some(same.state), user, &config, at + TimeDelta::hours(26));
    assert_eq!(next.state.current_streak, 2);
    let older = compute_update(Some(next.state.clone()), user, &config, at);
    assert_eq!(older, next);
    let bridged = compute_update(Some(next.state), user, &config, at + TimeDelta::hours(74));
    assert_eq!(bridged.state.current_streak, 3);
    assert_eq!(bridged.state.freezes_used, 1);
    assert!(bridged.freeze_consumed);
    assert!(!consume_freeze(bridged.state.clone(), &config).freeze_consumed);
    assert!(!is_stale(
        &bridged.state,
        &config,
        at + TimeDelta::hours(121)
    ));
    assert!(is_stale(
        &bridged.state,
        &config,
        at + TimeDelta::hours(122)
    ));
    let reset = compute_update(
        Some(bridged.state),
        user,
        &config,
        at + TimeDelta::hours(122),
    );
    assert!(reset.reset);
    assert_eq!(reset.state.current_streak, 1);
    assert_eq!(reset.state.longest_streak, 3);
    assert_eq!(reset.state.freezes_used, 0);
}

#[derive(Clone)]
struct AllowOne(Uuid);

#[async_trait]
impl ConfigResolver for AllowOne {
    async fn resolve(&self, user: Uuid, _kind: &str) -> Option<Overrides> {
        (self.0 == user).then_some(Overrides {
            freezes_per_period: 1,
            ..Overrides::default()
        })
    }
}

async fn request(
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
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let data = to_bytes(response.into_body(), 32_000).await.unwrap();
    (status, serde_json::from_slice(&data).unwrap())
}

async fn register(api: &Router) -> (Uuid, String) {
    let username = format!("rust-{}", Uuid::new_v4());
    let (status, body) = request(
        api,
        "POST",
        "/users",
        None,
        json!({
            "username": username,
            "email": format!("{username}@example.test"),
            "password": Uuid::new_v4().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    (
        body["user"]["id"].as_str().unwrap().parse().unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn exercise_streaks(database: Arc<dyn Database>) {
    let mut key = [0; 32];
    key[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    key[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let auth = Auth::new(database.clone(), &key, AuthConfig::default())
        .await
        .unwrap();
    let store = Streaks::open(database.clone()).await.unwrap();
    let router = auth.router();
    let (user, token) = register(&router).await;
    let (other, other_token) = register(&router).await;
    let mut resource = StreakResource::new(store.clone(), auth);
    assert!(!resource.clear_resolver());
    let mut resource = resource.with_resolver(Arc::new(AllowOne(user)));
    assert!(resource.resolver().is_some());
    assert!(resource.clear_resolver());
    let resource = resource.with_resolver(Arc::new(AllowOne(user)));
    let app = router.merge(resource.router());
    let kind = format!("rust-lesson-{}", Uuid::new_v4());
    let path = format!("/streaks/{kind}");
    let freeze = format!("{path}/freeze");
    let (status, body) = request(&app, "GET", &path, None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["errorKey"], "resource.error.unauthorized");
    let (status, body) = request(&app, "POST", &freeze, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["freezeConsumed"], false);
    assert!(body["state"]["last_activity_date"].is_null());
    let (status, body) = request(&app, "POST", &path, Some(&token), json!({
        "userId": other, "when":"1900-01-01T00:00:00Z", "current_streak":99,"freezes_per_period":999,
    })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"]["user_id"], user.to_string());
    assert_eq!(body["state"]["activity_kind"], kind);
    assert_eq!(body["state"]["current_streak"], 1);
    let recorded_at = body["state"]["last_activity_date"]
        .as_str()
        .unwrap()
        .parse::<DateTime<Utc>>()
        .unwrap();
    assert!((0..15).contains(&(Utc::now() - recorded_at).num_seconds()));
    let (status, body) = request(&app, "GET", &path, Some(&other_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["user_id"], other.to_string());
    assert_eq!(body["current_streak"], 0);
    let (status, _) = request(&app, "POST", &path, Some(&other_token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = request(
        &app,
        "POST",
        &freeze,
        Some(&other_token),
        json!({"freezes_per_period":999}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["freezeConsumed"], false);
    let (status, body) = request(&app, "POST", &freeze, Some(&token), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["freezeConsumed"], true);
    let (status, body) = request(
        &app,
        "POST",
        &freeze,
        Some(&token),
        json!({"freezes_per_period":999}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["freezeConsumed"], false);
    assert_eq!(body["state"]["freezes_used"], 1);

    let config = Config::new(kind.clone());
    let new_time = Utc::now() + TimeDelta::hours(26);
    let (first, retry) = tokio::join!(
        store.record(user, &config, new_time),
        store.record(user, &config, new_time)
    );
    assert_eq!(first.unwrap().state.current_streak, 2);
    assert_eq!(retry.unwrap().state.current_streak, 2);
    assert!(
        store
            .audit(user, &config, new_time + TimeDelta::hours(48))
            .await
            .unwrap()
    );
    let state = store.read(user, &kind).await.unwrap();
    assert_eq!(
        (
            state.current_streak,
            state.longest_streak,
            state.freezes_used
        ),
        (0, 2, 0)
    );
    database
        .query(
            "DELETE FROM streaks WHERE activity_kind = $1",
            &[Parameter::Text(&kind)],
        )
        .await
        .unwrap();
    for id in [user, other] {
        database
            .query(
                "DELETE FROM users WHERE id = $1",
                &[Parameter::Text(&id.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_streak_isolates_users_and_serializes_transitions() {
    let db = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    exercise_streaks(Arc::new(db)).await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database named rust-* in MOLECULE_TEST_POSTGRESQL_URL"]
async fn postgres_streak_isolates_users_and_serializes_transitions() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL")
        .expect("set the disposable PostgreSQL database URL");
    let parsed = url::Url::parse(&url).unwrap_or_else(|_| panic!("Invalid PostgreSQL fixture URL"));
    assert!(
        parsed.path().starts_with("/rust-"),
        "database name must start with rust-"
    );
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    exercise_streaks(Arc::new(db)).await;
}
