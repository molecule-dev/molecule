use std::{process::Command, sync::Arc};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    http::{StatusCode, header},
};
use chrono::NaiveDate;
use molecule_api::{
    bond::Registry,
    database::{Database, Parameter},
};
use molecule_api_auth::{Auth, AuthConfig};
use molecule_api_event_type::{
    Dialect, EventTypeStore, EventTypes, LOCATION_KINDS, LocationKind, WeeklyRule, generate_slots,
    is_valid_slug,
};
use molecule_api_password_bcrypt::Bcrypt;
use molecule_api_sqlx::{FailureReporter, Postgres, Sqlite};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

async fn call(
    router: &Router,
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
    let body = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1_000_000).await.unwrap();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (status, body)
}

async fn register(api: &Router) -> (Uuid, String) {
    let username = format!("rust-{}", Uuid::new_v4().simple());
    let (status, body) = call(
        api,
        "POST",
        "/users",
        None,
        json!({
            "username":username, "email":format!("{username}@example.test"),
            "password":Uuid::new_v4().to_string()
        }),
    )
    .await;

    assert_eq!(status, StatusCode::CREATED);
    (
        body["user"]["id"].as_str().unwrap().parse().unwrap(),
        body["accessToken"].as_str().unwrap().to_owned(),
    )
}

async fn contract(database: Arc<dyn Database>, dialect: Dialect) {
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = EventTypeStore::open(database.clone(), dialect)
        .await
        .unwrap();
    let api = auth
        .router()
        .merge(EventTypes::new(store, auth, Arc::new(Registry::default())).router());
    let (owner, token) = register(&api).await;
    let (other, other_token) = register(&api).await;
    let as_owner = Some(token.as_str());
    let as_other = Some(other_token.as_str());
    let root = "/event-types";
    let rules = "/event-types/availability/rules";
    assert_eq!(
        call(&api, "GET", root, None, Value::Null).await,
        (StatusCode::UNAUTHORIZED, json!({"error": "Unauthorized."}))
    );
    assert_eq!(
        call(&api, "GET", rules, None, Value::Null).await.0,
        StatusCode::UNAUTHORIZED
    );
    let slug = format!("rust-{}", Uuid::new_v4().simple());
    let invalid = call(
        &api,
        "POST",
        root,
        as_owner,
        json!({ "name": "Rust event", "slug": "Invalid slug" }),
    )
    .await;
    assert_eq!(invalid.0, StatusCode::BAD_REQUEST);
    assert_eq!(invalid.1["errors"][0]["field"], "slug");
    let event_name = format!("rust-{}x", "💚".repeat(57));
    let (status, event) = call(&api, "POST", root, as_owner, json!({
        "name": event_name, "slug": slug, "owner_id": other,
        "location_kind":"in_person", "location_value": { "address": "rust-synthetic" }, "max_per_day": 3
    })).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(event["name"], event_name);
    assert_eq!(event["owner_id"], owner.to_string());
    assert_eq!(event["duration_minutes"], 30);
    assert_eq!(event["min_notice_minutes"], 240);
    assert_eq!(event["is_active"], true);
    assert_eq!(event["location_value"]["address"], "rust-synthetic");
    assert_eq!(event["max_per_day"], 3);
    assert!(event["created_at"].as_str().unwrap().ends_with('Z'));
    let path = format!("{root}/{}", event["id"].as_str().unwrap());
    let path_alias = format!("{path}/");
    let by_slug = format!("{root}/by-slug/{slug}");
    let availability = format!("{by_slug}/availability?date=2026-05-13");
    assert_eq!(
        call(&api, "GET", &format!("{by_slug}/"), None, Value::Null).await,
        (StatusCode::OK, json!({ "eventType": event }))
    );
    let compact = format!("{root}/{}", event["id"].as_str().unwrap().replace('-', ""));
    for alias in [&path_alias, &compact] {
        assert_eq!(
            call(&api, "GET", alias, as_owner, Value::Null).await,
            (StatusCode::OK, event.clone())
        );
    }
    for (method, input) in [
        ("GET", Value::Null),
        ("PUT", json!({ "name": "rust-denied" })),
        ("DELETE", Value::Null),
    ] {
        assert_eq!(
            call(&api, method, &path, as_other, input).await,
            (
                StatusCode::NOT_FOUND,
                json!({"error":"Event type not found"})
            )
        );
    }
    assert_eq!(
        call(&api, "GET", root, as_other, Value::Null).await.1,
        json!([])
    );

    let window = json!([{ "day_of_week":3, "start_minute":540, "end_minute":720, "timezone":"America/Toronto" }]);
    let rules_alias = format!("{rules}/");
    let (status, saved) = call(&api, "PUT", &rules_alias, as_owner, window.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved[0]["user_id"], owner.to_string());
    assert_eq!(saved[0]["timezone"], "America/Toronto");
    let (status, open) = call(&api, "GET", &availability, None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let slots = open["slots"].as_array().unwrap();
    assert_eq!(slots.len(), 6);
    assert_eq!(
        slots[0],
        json!({
            "start": "2026-05-13T09:00:00.000Z", "end": "2026-05-13T09:30:00.000Z", "available": true
        })
    );
    assert_eq!(slots[5]["end"], "2026-05-13T12:00:00.000Z");
    assert_eq!(open["duration_minutes"], 30);
    let (status, rolled) = call(
        &api,
        "GET",
        &format!("{by_slug}/availability?date=2026-06-31"),
        None,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rolled["slots"][0]["start"], "2026-07-01T09:00:00.000Z");
    for date in ["2026-06-00", "2026-06-32", "2026-13-01"] {
        assert_eq!(
            call(
                &api,
                "GET",
                &format!("{by_slug}/availability?date={date}"),
                None,
                Value::Null,
            )
            .await,
            (StatusCode::OK, json!({"slots": [], "duration_minutes": 30}))
        );
    }
    for (query, code, message) in [
        (
            "",
            "invalid_type",
            "Invalid input: expected string, received undefined",
        ),
        (
            "?date=2026-05-13&date=2026-05-14",
            "invalid_type",
            "Invalid input: expected string, received array",
        ),
        (
            "?date=2026-05-1a",
            "invalid_format",
            "date must be YYYY-MM-DD",
        ),
    ] {
        assert_eq!(
            call(
                &api,
                "GET",
                &format!("{by_slug}/availability/{query}"),
                None,
                Value::Null
            )
            .await,
            (
                StatusCode::BAD_REQUEST,
                json!({"error":"Validation failed","errors":[{"field":"date","code":code,"message":message}]}),
            )
        );
    }
    assert_eq!(
        call(&api, "GET", rules, as_other, Value::Null).await.1,
        json!([])
    );

    let (status, updated) = call(&api, "PUT", &path_alias, as_owner, json!({
        "buffer_after_minutes": 15, "description": null, "location_value": null, "max_per_day": null
    })).await;
    assert_eq!(status, StatusCode::OK);
    assert!(updated["location_value"].is_null());
    assert!(updated["max_per_day"].is_null());
    assert_eq!(updated["updated_at"], event["updated_at"]);
    let (_, open) = call(&api, "GET", &availability, None, Value::Null).await;
    assert_eq!(open["slots"].as_array().unwrap().len(), 4);
    assert_eq!(open["slots"][1]["start"], "2026-05-13T09:45:00.000Z");

    let (status, _) = call(
        &api,
        "PUT",
        rules,
        as_owner,
        json!([
            { "day_of_week":3, "start_minute":600, "end_minute":601, "timezone":"UTC" },
            { "day_of_week":3, "start_minute":700, "end_minute":600, "timezone":"UTC" }
        ]),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        call(&api, "GET", rules, as_owner, Value::Null).await.1,
        saved
    );

    let replacement = json!([
        { "day_of_week":3, "start_minute":600, "end_minute":690, "timezone":"UTC" },
        { "day_of_week":4, "start_minute":600, "end_minute":690, "timezone":"UTC" }
    ]);
    let (first, second) = tokio::join!(
        call(&api, "PUT", rules, as_owner, window),
        call(&api, "PUT", rules, as_owner, replacement)
    );
    assert_eq!((first.0, second.0), (StatusCode::OK, StatusCode::OK));
    assert_eq!(first.1.as_array().unwrap().len(), 1);
    assert_eq!(second.1.as_array().unwrap().len(), 2);
    let snapshot = call(&api, "GET", rules, as_owner, Value::Null).await.1;
    assert!(snapshot == first.1 || snapshot == second.1);

    assert_eq!(
        call(&api, "PUT", &path, as_owner, json!({ "is_active": false }))
            .await
            .0,
        StatusCode::OK
    );
    for path in [by_slug.as_str(), availability.as_str()] {
        assert_eq!(
            call(&api, "GET", path, None, Value::Null).await,
            (
                StatusCode::NOT_FOUND,
                json!({ "error": "Event type not found" })
            )
        );
    }
    assert_eq!(
        call(&api, "GET", root, as_owner, Value::Null).await.1[0]["is_active"],
        false
    );
    assert_eq!(
        call(&api, "DELETE", &path, as_owner, Value::Null).await,
        (StatusCode::NO_CONTENT, Value::Null)
    );
    assert_eq!(
        call(&api, "GET", root, as_owner, Value::Null).await.1,
        json!([])
    );
    assert_eq!(
        call(&api, "PUT", rules, as_owner, json!([])).await.1,
        json!([])
    );
    for user in [owner, other] {
        database
            .query(
                "DELETE FROM users WHERE id=$1",
                &[Parameter::Text(&user.to_string())],
            )
            .await
            .unwrap();
    }
    database.close().await;
}

#[tokio::test]
async fn sqlite_event_catalog_and_atomic_availability() {
    let database = Sqlite::open("sqlite::memory:", FailureReporter::default())
        .await
        .unwrap();
    contract(Arc::new(database), Dialect::Sqlite).await;
}

#[tokio::test]
async fn event_type_validation_boundaries_slug_uniqueness_and_slot_generation() {
    assert_eq!(
        LOCATION_KINDS.map(LocationKind::as_str),
        ["video", "phone", "in_person", "custom"]
    );
    for ok in ["a", "0", "30-min", "quick-chat-2"] {
        assert!(is_valid_slug(ok), "expected valid slug: {ok}");
    }
    for bad in ["", "-a", "a-", "Upper", "a_b", "a b"] {
        assert!(!is_valid_slug(bad), "expected invalid slug: {bad}");
    }

    // Direct slot generation contract: day_of_week filtering, before+after buffers, partial leftover rejection.
    let wed = NaiveDate::from_ymd_opt(2026, 5, 13).unwrap();
    let thu = NaiveDate::from_ymd_opt(2026, 5, 14).unwrap();
    let fri = NaiveDate::from_ymd_opt(2026, 5, 15).unwrap();
    let rules = vec![
        WeeklyRule {
            day_of_week: 3,
            start_minute: 9 * 60,
            end_minute: 12 * 60,
            timezone: "UTC".into(),
        },
        WeeklyRule {
            day_of_week: 4,
            start_minute: 13 * 60,
            end_minute: 17 * 60,
            timezone: "UTC".into(),
        },
    ];
    assert_eq!(generate_slots(wed, 30, 0, 0, rules.clone()).len(), 6);
    assert_eq!(generate_slots(thu, 30, 0, 0, rules.clone()).len(), 8);
    assert!(generate_slots(fri, 30, 0, 0, rules.clone()).is_empty());
    // 30min + 15 before + 15 after = 60min cadence over 180min window -> 3 slots.
    assert_eq!(generate_slots(wed, 30, 15, 15, rules.clone()).len(), 3);
    // 90min fits 2x in 180min; 100min fits 1x (80min leftover rejected).
    assert_eq!(generate_slots(wed, 90, 0, 0, rules.clone()).len(), 2);
    assert_eq!(generate_slots(wed, 100, 0, 0, rules.clone()).len(), 1);
    assert!(generate_slots(wed, 0, 0, 0, rules).is_empty());

    // Store active-only listing + HTTP validation boundaries + duplicate slug + empty PUT.
    let database = Arc::new(
        Sqlite::open("sqlite::memory:", FailureReporter::default())
            .await
            .unwrap(),
    );
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let store = EventTypeStore::open(database.clone(), Dialect::Sqlite)
        .await
        .unwrap();
    let api = auth
        .router()
        .merge(EventTypes::new(store.clone(), auth, Arc::new(Registry::default())).router());
    let (owner, token) = register(&api).await;
    let as_owner = Some(token.as_str());

    let (status, active_ev) = call(
        &api,
        "POST",
        "/event-types",
        as_owner,
        json!({ "name": "Active consult", "slug": "active-consult", "position": 2 }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, inactive_ev) = call(
        &api,
        "POST",
        "/event-types",
        as_owner,
        json!({ "name": "Draft consult", "slug": "draft-consult", "is_active": false, "position": 1 }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(inactive_ev["is_active"], false);

    // Store list(owner, false) returns only active; list(owner, true) returns both ordered by position.
    let active_only = store.list(owner, false).await.unwrap();
    assert_eq!(active_only.len(), 1);
    assert_eq!(active_only[0].slug, "active-consult");
    let all_owned = store.list(owner, true).await.unwrap();
    assert_eq!(all_owned.len(), 2);
    assert_eq!(all_owned[0].slug, "draft-consult");
    assert_eq!(all_owned[1].slug, "active-consult");

    // Duplicate slug is rejected by unique constraint.
    assert_eq!(
        call(
            &api,
            "POST",
            "/event-types",
            as_owner,
            json!({ "name": "Dup", "slug": "active-consult" }),
        )
        .await
        .0,
        StatusCode::INTERNAL_SERVER_ERROR
    );

    // Empty PUT leaves record unchanged and returns 200.
    let active_path = format!("/event-types/{}", active_ev["id"].as_str().unwrap());
    assert_eq!(
        call(&api, "PUT", &active_path, as_owner, json!({})).await,
        (StatusCode::OK, active_ev)
    );

    // Validation boundaries for create & rules.
    for payload in [
        json!({ "name": "", "slug": "ok-slug" }),
        json!({ "name": "a".repeat(121), "slug": "ok-slug" }),
        json!({ "name": "Ok", "slug": "ok-slug", "description": "d".repeat(2001) }),
        json!({ "name": "Ok", "slug": "ok-slug", "color": "c".repeat(41) }),
        json!({ "name": "Ok", "slug": "ok-slug", "duration_minutes": 4 }),
        json!({ "name": "Ok", "slug": "ok-slug", "duration_minutes": 481 }),
        json!({ "name": "Ok", "slug": "ok-slug", "duration_minutes": 15.5 }),
        json!({ "name": "Ok", "slug": "ok-slug", "buffer_before_minutes": 241 }),
        json!({ "name": "Ok", "slug": "ok-slug", "buffer_after_minutes": 241 }),
        json!({ "name": "Ok", "slug": "ok-slug", "min_notice_minutes": 10081 }),
        json!({ "name": "Ok", "slug": "ok-slug", "max_per_day": 0 }),
        json!({ "name": "Ok", "slug": "ok-slug", "max_per_day": 101 }),
        json!({ "name": "Ok", "slug": "ok-slug", "location_kind": "teleport" }),
    ] {
        let (code, body) = call(&api, "POST", "/event-types", as_owner, payload).await;
        assert_eq!(code, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(body["error"], "Validation failed");
    }
    for bad_rules in [
        json!([{ "day_of_week": 7, "start_minute": 0, "end_minute": 60, "timezone": "UTC" }]),
        json!([{ "day_of_week": 1, "start_minute": 1440, "end_minute": 1440, "timezone": "UTC" }]),
        json!([{ "day_of_week": 1, "start_minute": 0, "end_minute": 1441, "timezone": "UTC" }]),
        json!([{ "day_of_week": 1, "start_minute": 0, "end_minute": 60, "timezone": "" }]),
    ] {
        let (code, body) = call(
            &api,
            "PUT",
            "/event-types/availability/rules",
            as_owner,
            bad_rules,
        )
        .await;
        assert_eq!(code, StatusCode::BAD_REQUEST, "{body}");
    }
    database.close().await;
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture database named rust-*"]
async fn postgres_event_catalog_and_atomic_availability() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("PostgreSQL fixture URL");
    assert!(
        url.split('?')
            .next()
            .and_then(|url| url.rsplit('/').next())
            .is_some_and(|database| database.starts_with("rust-"))
    );
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap_or_else(|_| panic!("could not open PostgreSQL fixture"));
    contract(Arc::new(database), Dialect::Postgres).await;
}

#[derive(Deserialize)]
struct ReferenceResponse {
    events: Vec<Uuid>,
    cases: Vec<ReferenceCase>,
}

#[derive(Deserialize)]
struct ReferenceCase {
    label: String,
    method: String,
    route: String,
    actor: String,
    input: Value,
    status: u16,
    body: Value,
}

#[tokio::test]
#[ignore = "requires the pinned Express event type package and a rust-prefixed PostgreSQL database"]
async fn event_types_share_http_and_availability_with_the_published_provider() {
    let modules = std::env::var_os("MOLECULE_TEST_EVENT_TYPES_JS_MODULES").unwrap();
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    let database: Arc<dyn Database> = Arc::new(
        Postgres::open(&url, FailureReporter::default())
            .await
            .unwrap(),
    );
    let (store, parallel) = tokio::join!(
        EventTypeStore::open(database.clone(), Dialect::Postgres),
        EventTypeStore::open(database.clone(), Dialect::Postgres)
    );
    parallel.unwrap();
    let seed = [Uuid::new_v4().into_bytes(), Uuid::new_v4().into_bytes()].concat();
    let auth = Auth::with_password_provider(
        database.clone(),
        &seed,
        AuthConfig::default(),
        Arc::new(Bcrypt::new(4).unwrap()),
    )
    .await
    .unwrap();
    let api = auth
        .router()
        .merge(EventTypes::new(store.unwrap(), auth, Arc::default()).router());
    let (owner, token) = register(&api).await;
    let (reader, reader_token) = register(&api).await;
    let result =
        tokio::spawn(async move {
            let root = "/event-types";
            let slug = format!("rust-{}", Uuid::new_v4().simple());
            let (status, record) = call(&api, "POST", root, Some(&token), json!({
            "slug": slug, "name": "Rust event created by Axum",
            "location_kind": "in_person", "location_value": {"address":"rust-fixture-address"},
        })).await;
            assert_eq!(status, StatusCode::CREATED);
            let event_id = record["id"].as_str().unwrap().to_owned();
            let output = Command::new("node")
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap())
                .env("MOLECULE_TEST_POSTGRESQL_URL", url)
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/event-type-reference.mjs"
                ))
                .arg(modules)
                .args([owner.to_string(), reader.to_string(), event_id, slug])
                .output()
                .unwrap();
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                output.status.success(),
                "published event types failed at {}",
                stderr
                    .lines()
                    .find(|line| line.starts_with("rust-event-check-"))
                    .unwrap_or("initialization")
            );
            let reference: ReferenceResponse = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(reference.cases.len(), 21);
            for case in reference.cases {
                let actor = match case.actor.as_str() {
                    "owner" => Some(token.as_str()),
                    "reader" => Some(reader_token.as_str()),
                    "anonymous" => None,
                    _ => panic!("unknown reference actor"),
                };
                let (status, body) = call(&api, &case.method, &case.route, actor, case.input).await;
                assert_eq!(status.as_u16(), case.status, "{}", case.label);
                assert_eq!(body, case.body, "{}", case.label);
            }
            assert_eq!(reference.events.len(), 2);
            for event in reference.events {
                assert_eq!(
                    call(
                        &api,
                        "DELETE",
                        &format!("{root}/{event}"),
                        Some(&token),
                        Value::Null
                    )
                    .await
                    .0,
                    204
                );
            }
            let rules = format!("{root}/availability/rules");
            assert_eq!(
                call(&api, "PUT", &rules, Some(&token), json!([])).await,
                (StatusCode::OK, json!([]))
            );
        })
        .await;
    for (table, actor_column) in [
        ("event_types", "owner_id"),
        ("availability_rules", "user_id"),
        ("users", "id"),
    ] {
        database
            .query(
                &format!("DELETE FROM {table} WHERE {actor_column}::text IN ($1, $2)"),
                &[
                    Parameter::Text(&owner.to_string()),
                    Parameter::Text(&reader.to_string()),
                ],
            )
            .await
            .unwrap();
    }
    result.unwrap();
}
